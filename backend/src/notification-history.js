const path = require('path');
const winston = require('winston');

/**
 * 独立的文件日志器，绕过全局 console.error。
 * 全局 console.error 会触发 Bark 错误告警，而告警流程本身又会写通知历史入库，
 * 数据库故障时会形成 "错误日志 → Bark告警 → 写库失败 → 再打错误日志" 的递归雪崩。
 */
const historyErrorLogger = winston.createLogger({
  level: 'error',
  transports: [
    new winston.transports.File({
      filename: path.join(__dirname, '..', 'logs', 'notification-history-error.log'),
      maxsize: 5242880,
      maxFiles: 2
    })
  ]
});

/**
 * 记录通知历史到数据库
 * @param {Object} params - 通知参数
 * @param {string} params.channel - 通知渠道 ('bark' | 'email')
 * @param {string} params.title - 通知标题
 * @param {string} params.body - 通知正文
 * @param {string} [params.recipient] - 接收者
 * @param {string} [params.group] - 消息分组
 * @param {string} [params.level] - 推送级别
 * @param {string} [params.sound] - 铃声
 * @param {string} params.status - 发送状态 ('success' | 'failed')
 * @param {string} [params.errorMessage] - 错误信息
 * @param {Object} [params.metadata] - 额外元数据
 */
async function recordNotificationHistory(params) {
  try {
    const {
      channel,
      title,
      body,
      recipient,
      group,
      level,
      sound,
      status,
      errorMessage,
      metadata
    } = params;
    
    // 验证必要参数
    if (!channel || !title || !body || !status) {
      console.warn('[通知历史] ⚠️ 缺少必要参数，跳过记录');
      console.warn(`[通知历史] 🔍 参数详情 - channel: ${channel}, title: ${title ? '已提供' : '缺失'}, body: ${body ? '已提供' : '缺失'}, status: ${status}`);
      return;
    }
    
    // 懒加载 db-utils，打破 db-utils → logger → notification-history → db-utils 的循环依赖
    const dbManager = require('./db-utils');
    // 使用execute而不是getConnection，确保连接自动释放
    await dbManager.execute(
      `INSERT INTO notification_history 
      (channel, title, body, recipient, \`group\`, level, sound, status, error_message, metadata)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        channel,
        title,
        body,
        recipient || null,
        group || null,
        level || null,
        sound || null,
        status,
        errorMessage || null,
        metadata ? JSON.stringify(metadata) : null
      ]
    );
    
    console.info(`[通知历史] ✅ 已记录${channel === 'bark' ? 'Bark' : '邮件'}通知: ${title}`);
    
  } catch (error) {
    // 使用独立日志器记录失败，避免经由全局 console.error 再次触发 Bark 告警形成递归
    historyErrorLogger.error(
      `[通知历史] 记录失败: ${error.message} | channel: ${params?.channel}, title: ${params?.title}, status: ${params?.status}`
    );
    // 不抛出错误，避免影响主流程
  }
}

module.exports = {
  recordNotificationHistory
};
