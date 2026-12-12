/**
 * 在线状态追踪模块
 * 心跳上报写入 user_presence 表，多 worker 部署下共享同一份数据
 */

const { getClientIp } = require('./get-client-ip');

// 超过该时长无心跳视为离线（分钟）
const PRESENCE_WINDOW_MINUTES = 5;
// 在线人数结果缓存（毫秒），避免轮询高发时频繁查库
const COUNT_CACHE_MS = 10 * 1000;
// 过期记录清理的最小间隔（毫秒）
const CLEANUP_INTERVAL_MS = 10 * 60 * 1000;
// 清理多久之前的过期记录（天）
const CLEANUP_MAX_AGE_DAYS = 1;
// 虚拟人数变化的时间窗口（毫秒）：同一窗口内所有 worker 返回相同的虚拟值，
// 避免轮询时人数在新旧两个值之间跳动
const VIRTUAL_WINDOW_MS = 10 * 60 * 1000;

/**
 * 读取虚拟在线人数配置（.env 可配）
 * ONLINE_COUNT_VIRTUAL_ENABLED: 是否开启虚拟人数叠加
 * ONLINE_COUNT_VIRTUAL_MIN/MAX: 叠加的随机数范围（含边界）
 */
function getVirtualConfig() {
  const enabled = process.env.ONLINE_COUNT_VIRTUAL_ENABLED === 'true';
  let min = parseInt(process.env.ONLINE_COUNT_VIRTUAL_MIN, 10);
  let max = parseInt(process.env.ONLINE_COUNT_VIRTUAL_MAX, 10);

  if (!Number.isInteger(min) || min < 0) min = 10;
  if (!Number.isInteger(max) || max < 0) max = 50;
  if (min > max) [min, max] = [max, min];

  return { enabled, min, max };
}

/**
 * 计算当前时间窗口的虚拟人数（确定性伪随机，窗口内共享）
 */
function getVirtualOffset() {
  const { enabled, min, max } = getVirtualConfig();
  if (!enabled || max === 0) return 0;

  const windowId = Math.floor(Date.now() / VIRTUAL_WINDOW_MS);
  let hash = (windowId << 5) - windowId + 0x9e3779b9;
  hash = hash & hash;

  const span = max - min + 1;
  return min + (Math.abs(hash) % span);
}

function initialize(db) {
  let cachedCount = null;
  let cachedAt = 0;
  let lastCleanupAt = 0;

  async function cleanupStale() {
    if (Date.now() - lastCleanupAt < CLEANUP_INTERVAL_MS) return;
    lastCleanupAt = Date.now();
    try {
      await db.execute(
        `DELETE FROM user_presence WHERE last_seen < DATE_SUB(NOW(), INTERVAL ${CLEANUP_MAX_AGE_DAYS} DAY)`
      );
    } catch (error) {
      console.warn('[在线状态] 清理过期心跳记录失败:', error.message);
    }
  }

  async function getOnlineCount() {
    let realCount;
    if (cachedCount !== null && Date.now() - cachedAt < COUNT_CACHE_MS) {
      realCount = cachedCount;
    } else {
      const [rows] = await db.execute(
        `SELECT COUNT(*) AS count FROM user_presence WHERE last_seen >= DATE_SUB(NOW(), INTERVAL ${PRESENCE_WINDOW_MINUTES} MINUTE)`
      );
      cachedCount = Number(rows[0].count) || 0;
      cachedAt = Date.now();
      realCount = cachedCount;
    }
    // 真实人数 + 可配置的虚拟人数（冒充活跃度），开关与范围见 .env
    return realCount + getVirtualOffset();
  }

  // 心跳上报：记录用户最后活跃时间
  const heartbeatHandler = async (req, res) => {
    const { username } = req.body || {};

    if (!username || typeof username !== 'string' || username.trim().length === 0 || username.length > 255) {
      return res.status(400).json({ success: false, error: '缺少有效的用户名' });
    }

    try {
      await db.execute(
        `INSERT INTO user_presence (username, last_seen) VALUES (?, NOW())
         ON DUPLICATE KEY UPDATE last_seen = NOW()`,
        [username.trim()]
      );

      cleanupStale();

      return res.json({ success: true, count: await getOnlineCount() });
    } catch (error) {
      console.error(`[在线状态] 心跳写入失败 - 用户: ${username}, IP: ${getClientIp(req)}, 错误: ${error.message}`);
      return res.status(500).json({ success: false, error: '心跳上报失败' });
    }
  };

  // 查询实时在线人数
  const countHandler = async (req, res) => {
    try {
      return res.json({ success: true, count: await getOnlineCount() });
    } catch (error) {
      console.error(`[在线状态] 在线人数查询失败 - IP: ${getClientIp(req)}, 错误: ${error.message}`);
      return res.status(500).json({ success: false, error: '在线人数查询失败' });
    }
  };

  return { heartbeatHandler, countHandler };
}

module.exports = { initialize };
