const mysql = require('mysql2/promise');

// 确保console.safe被定义（用于PM2集群环境的安全日志输出）
if (!console.safe) {
  try {
    require('./logger');
  } catch (err) {
    // 如果logger模块加载失败，提供一个简单的fallback
    console.safe = console.log;
  }
}

class DatabaseManager {
  constructor() {
    this.pool = null;
    this.isConnected = false;
    this.monitorInterval = null;
    // 单飞重连锁：并发调用共享同一次重连，避免多次 pool.end() 互相踩踏
    this.reconnectPromise = null;
    // 判断是否为日志进程（只在进程 0 中记录日志）
    this.isLogProcess = process.env.NODE_APP_INSTANCE === '0' || !process.env.NODE_APP_INSTANCE;
  }

  /**
   * 初始化数据库连接池
   */
  async initializePool() {
    try {
      const poolConfig = {
        host: process.env.DB_HOST || 'localhost',
        user: process.env.DB_USER || 'root',
        password: process.env.DB_PASSWORD || '',
        database: process.env.DB_NAME || 'degree_management',
        port: process.env.DB_PORT || 3306,
        timezone: process.env.DB_TIMEZONE || '+08:00',
        waitForConnections: process.env.DB_WAIT_FOR_CONNECTIONS === 'true' || true,
        connectionLimit: parseInt(process.env.DB_CONNECTION_LIMIT) || 10,
        queueLimit: parseInt(process.env.DB_QUEUE_LIMIT) || 0,
        connectTimeout: parseInt(process.env.DB_CONNECT_TIMEOUT) || 10000
        // 移除了 acquireTimeout 和 timeout，因为它们会产生警告
      };

      this.pool = mysql.createPool(poolConfig);
      
      // 测试连接
      const connection = await this.pool.getConnection();
      try {
        await connection.execute(`SET time_zone = '${process.env.DB_TIMEZONE || '+08:00'}'`);
      } finally {
        connection.release();
      }
      
      this.isConnected = true;
      
      // 只在日志进程中打印初始化日志
      if (this.isLogProcess) {
        console.safe('数据库连接池初始化成功');
      }
      
      // 启动连接监控（重建时避免重复的定时器）
      this.stopConnectionMonitoring();
      this.startConnectionMonitoring();
      
      return this.pool;
    } catch (err) {
      this.isConnected = false;
      // 清理初始化失败的连接池，避免残留死连接
      const brokenPool = this.pool;
      this.pool = null;
      if (brokenPool) {
        try {
          await brokenPool.end();
        } catch (_) {
          // 连接已关闭时 end() 会抛错，忽略即可
        }
      }
      // 使用 warn 而非 error：避免触发 Bark 告警 → 通知历史写库失败 → 再打 error 的递归循环
      console.warn('数据库连接池初始化失败:', err.message);
      throw err;
    }
  }

  /**
   * 获取数据库连接
   */
  async getConnection() {
    if (!this.pool || !this.isConnected) {
      await this.reconnect();
    }
    
    try {
      const connection = await this.pool.getConnection();
      return connection;
    } catch (err) {
      // 使用 warn 而非 error：避免触发 Bark 告警 → 通知历史写库失败 → 再打 error 的递归循环
      console.warn('获取数据库连接失败，尝试重建连接池:', err.message);
      await this.reconnect();
      return await this.pool.getConnection();
    }
  }

  /**
   * 执行查询（自动管理连接）
   */
  async execute(query, params = []) {
    const connection = await this.getConnection();
    try {
      const result = await connection.execute(query, params);
      return result;
    } finally {
      connection.release();
    }
  }

  /**
   * 执行非查询命令（用于不支持预编译语句的命令，如事务控制）
   */
  async executeNonQuery(query) {
    const connection = await this.getConnection();
    try {
      // 使用query方法而不是execute，因为某些命令不支持预编译语句
      const result = await connection.query(query);
      return result;
    } finally {
      connection.release();
    }
  }

  /**
   * 重新连接数据库（单飞模式：并发调用共享同一次重连）
   */
  async reconnect() {
    if (this.reconnectPromise) {
      return this.reconnectPromise;
    }
    this.reconnectPromise = this._doReconnect().finally(() => {
      this.reconnectPromise = null;
    });
    return this.reconnectPromise;
  }

  async _doReconnect() {
    if (this.isLogProcess) {
      console.safe('正在尝试重新连接数据库...');
    }
    this.isConnected = false;
    const oldPool = this.pool;
    this.pool = null;
    if (oldPool) {
      try {
        await oldPool.end();
      } catch (err) {
        // 连接已处于关闭状态时 end() 会抛出 "Can't add new command when connection is in closed state"
        // 忽略该错误，继续创建新连接池
      }
    }
    await this.initializePool();
    if (this.isLogProcess) {
      console.safe('数据库重新连接成功');
    }
  }

  /**
   * 启动连接监控
   */
  startConnectionMonitoring() {
    // 从环境变量读取监控间隔，默认 5 小时
    const healthCheckInterval = parseInt(process.env.DB_HEALTH_CHECK_INTERVAL) || 18000000;
    
    // 只在日志进程中进行健康检查和打印日志
    if (!this.isLogProcess) {
      return;
    }
    
    this.monitorInterval = setInterval(async () => {
      try {
        if (this.pool) {
          const connection = await this.pool.getConnection();
          await connection.ping();
          connection.release();
          
          console.safe('数据库连接池健康检查：连接正常');
        }
      } catch (err) {
        console.warn('数据库连接检查失败，正在尝试重新连接...', err.message);
        try {
          await this.reconnect();
        } catch (reconnectErr) {
          // 避免重连失败在定时器中抛出未处理拒绝导致进程退出
          console.warn('数据库健康检查重连失败:', reconnectErr.message);
        }
      }
    }, healthCheckInterval);
  }

  /**
   * 停止连接监控
   */
  stopConnectionMonitoring() {
    if (this.monitorInterval) {
      clearInterval(this.monitorInterval);
      this.monitorInterval = null;
      if (this.isLogProcess) {
        console.safe('数据库连接监控已停止');
      }
    }
  }

  /**
   * 关闭连接池
   */
  async close() {
    this.stopConnectionMonitoring();
    const pool = this.pool;
    this.pool = null;
    this.isConnected = false;
    if (pool) {
      try {
        await pool.end();
        if (this.isLogProcess) {
          console.safe('数据库连接池已关闭');
        }
      } catch (err) {
        // 连接已关闭时 end() 会抛错，关闭阶段直接忽略
      }
    }
  }

  /**
   * 获取连接池统计信息
   */
  getPoolStats() {
    if (this.pool) {
      // mysql2 的 Pool 对象将实际配置存储在 pool.pool.config 中
      const internalPool = this.pool.pool;
      const poolConfig = internalPool?.config || {};
      
      return {
        isConnected: this.isConnected,
        config: {
          connectionLimit: poolConfig.connectionLimit || 'N/A',
          queueLimit: poolConfig.queueLimit || 'N/A',
          waitForConnections: poolConfig.waitForConnections || 'N/A',
          connectTimeout: poolConfig.connectTimeout || poolConfig.timeout || 'N/A',
          idleTimeout: poolConfig.idleTimeout || 'N/A',
          acquireTimeout: poolConfig.acquireTimeout || 'N/A'
        },
        // 添加更多统计信息
        activeConnections: internalPool?._allConnections ? internalPool._allConnections.length : 'N/A',
        freeConnections: internalPool?._freeConnections ? internalPool._freeConnections.length : 'N/A',
        queuedRequests: internalPool?._connectionQueue ? internalPool._connectionQueue.length : 'N/A'
      };
    }
    return null;
  }
}

// 创建全局数据库管理器实例
const dbManager = new DatabaseManager();

module.exports = dbManager;