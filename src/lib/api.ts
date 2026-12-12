export interface User {
  id: string;
  username: string;
  remaining_logins: number;
  pdf_limit?: number;
  is_trial_user?: boolean | null; // 是否为体验版用户
}

export interface LoginResponse {
  success: boolean;
  user: User;
  error?: string;
  token?: string;
  sessionDuration?: number; // 会话时长（毫秒）
}

export interface UserData {
  studentStatus: any[];
  education: any[];
  degree: any[];
  exam: any[];
}

// 设置API基础URL
const API_BASE_URL = import.meta.env.VITE_API_BASE_URL || 'http://localhost:3001/api';

import { toast } from "@/hooks/use-toast";

/**
 * 检查响应是否为黑名单拦截，如果是则显示友好提示
 */
function checkBlacklistResponse(response: Response, data: any): boolean {
  // 检查是否是403状态码且包含错误信息
  if (response.status === 403 && (data.error || data.message)) {
    // 优先检查 isBlacklisted 标识字段
    const isBlacklisted = data.isBlacklisted === true;
    
    // 如果没有标识字段，则通过关键词检测
    let shouldShowAlert = isBlacklisted;
    
    if (!shouldShowAlert) {
      const errorMsg = data.message || data.error;
      // 检测黑名单相关的错误信息
      if (errorMsg.includes('封禁') || 
          errorMsg.includes('拉黑') || 
          errorMsg.includes('黑名单') ||
          errorMsg.includes('机器码') ||
          errorMsg.includes('拒绝访问')) {
        shouldShowAlert = true;
      }
    }
    
    if (shouldShowAlert) {
      // 使用toast显示封禁原因
      showBlacklistAlert(data.message || data.error);
      return true;
    }
  }
  
  return false;
}

/**
 * 显示黑名单封禁的toast提示
 */
let lastBlacklistMessage = '';
let lastBlacklistTime = 0;
const BLACKLIST_DEBOUNCE_TIME = 3000; // 3秒内不重复显示相同消息

function showBlacklistAlert(errorMessage: string) {
  const now = Date.now();
  
  // 如果相同的消息在3秒内已经显示过，则不再显示
  if (errorMessage === lastBlacklistMessage && (now - lastBlacklistTime) < BLACKLIST_DEBOUNCE_TIME) {
    return;
  }
  
  lastBlacklistMessage = errorMessage;
  lastBlacklistTime = now;
  
  toast({
    description: errorMessage,
  });
}

/**
 * 封装fetch请求，自动处理黑名单响应
 */
export async function fetchWithBlacklistCheck(url: string, options?: RequestInit): Promise<Response> {
  const response = await fetch(url, options);
  
  // 克隆响应以便可以多次读取
  const clonedResponse = response.clone();
  
  try {
    const data = await clonedResponse.json();
    checkBlacklistResponse(response, data);
  } catch (e) {
    // 如果不是JSON响应，尝试以文本方式读取
    try {
      const text = await clonedResponse.text();
      if (text) {
        checkBlacklistResponse(response, { error: text, message: text });
      }
    } catch (textErr) {
      // 如果连文本都读取失败，忽略
      console.warn('无法读取响应内容:', textErr);
    }
  }
  
  return response;
}

// 生成签名的辅助函数
export function generateSignature(
  method: string,
  url: string,
  params: Record<string, any>,
  timestamp: number
): string {
  // 获取密钥（在实际应用中应该更安全地存储）
  const secretKey = import.meta.env.VITE_API_SECRET_KEY || 'default_secret_key';
  
  // 将参数按字典序排序并拼接成字符串（过滤掉undefined值）
  const sortedParams = Object.keys(params)
    .filter(key => params[key] !== undefined)
    .sort()
    .map(key => `${key}=${params[key]}`)
    .join('&');
  
  // 构造待签名字符串
  const signString = `${method.toUpperCase()}${url}${sortedParams}${timestamp}`;
  
  // 使用简单哈希算法生成签名（仅作演示，生产环境中建议使用更安全的方法）
  let hash = 0;
  for (let i = 0; i < signString.length; i++) {
    const char = signString.charCodeAt(i);
    hash = ((hash << 5) - hash) + char;
    hash = hash & hash; // 转换为32位整数
  }
  
  // 使用secretKey来影响哈希值
  for (let i = 0; i < secretKey.length; i++) {
    const char = secretKey.charCodeAt(i);
    hash = ((hash << 5) - hash) + char;
    hash = hash & hash; // 转换为32位整数
  }
  
  return Math.abs(hash).toString(16);
}
// 创建带签名的请求选项
export function createSignedRequestOptions(method: string, url: string, body?: any) {
  const timestamp = Date.now();
  
  const signature = generateSignature(
    method,
    url,
    body || {},
    timestamp
  );
  
  return {
    method,
    headers: {
      'Content-Type': 'application/json',
      'X-Timestamp': timestamp.toString(),
      'X-Signature': signature,
      'X-App-Key': import.meta.env.VITE_APP_KEY || 'default_app_key'
    },
    body: body ? JSON.stringify(body) : undefined
  };
}

// 登录API
export const loginUser = async (username: string, password: string): Promise<LoginResponse> => {
  const options = createSignedRequestOptions('POST', '/api/auth', { username, password });
  const response = await fetchWithBlacklistCheck(`${API_BASE_URL}/auth`, options);

  const data = await response.json();
  
  return data;
};

// 注册API
export const registerUser = async (username: string, password: string): Promise<LoginResponse> => {
  const options = createSignedRequestOptions('POST', '/api/register', { username, password });
  const response = await fetchWithBlacklistCheck(`${API_BASE_URL}/register`, options);

  const data = await response.json();
  
  return data;
};

// 获取用户数据API
export const getUserData = async (userId: string): Promise<UserData> => {
  const options = createSignedRequestOptions('POST', '/api/get-user-data', { userId });
  const response = await fetchWithBlacklistCheck(`${API_BASE_URL}/get-user-data`, options);

  const data = await response.json();
  
  if (!response.ok) {
    throw new Error(data.error || '获取数据失败');
  }

  return {
    studentStatus: data.student_status || [],
    education: data.education || [],
    degree: data.degree || [],
    exam: data.exam || []
  };
};

// 更新数据API
export const updateData = async (
  table: string,
  action: 'insert' | 'update' | 'delete',
  userId: string,
  data?: any,
  id?: string
) => {
  const options = createSignedRequestOptions('POST', '/api/update-data', { table, action, data, id, userId });
  const response = await fetchWithBlacklistCheck(`${API_BASE_URL}/update-data`, options);

  const result = await response.json();
  
  if (!response.ok) {
    throw new Error(result.error || '操作失败');
  }

  return result;
};

// 修改密码API
export const changePassword = async (username: string, oldPassword: string, newPassword: string, token?: string) => {
  const options = createSignedRequestOptions('POST', '/api/change-password', { username, oldPassword, newPassword });
  
  // 如果有token，添加到请求头
  const headers: Record<string, string> = {
    ...options.headers
  };
  
  if (token) {
    headers['Authorization'] = `Bearer ${token}`;
  }
  
  const response = await fetchWithBlacklistCheck(`${API_BASE_URL}/change-password`, {
    ...options,
    headers
  });

  const data = await response.json();
  
  if (!response.ok) {
    throw new Error(data.error || '修改密码失败');
  }

  return data;
};

// 忘记密码重置API - 通过用户名和卡密验证重置密码
export const resetPassword = async (username: string, cardId: string, newPassword: string, confirmPassword: string) => {
  const options = createSignedRequestOptions('POST', '/api/reset-password', { 
    username, 
    cardId, 
    newPassword, 
    confirmPassword 
  });
  
  const response = await fetchWithBlacklistCheck(`${API_BASE_URL}/reset-password`, {
    ...options,
  });

  const data = await response.json();
  
  if (!response.ok) {
    throw new Error(data.error || '密码重置失败');
  }

  return data;
};

// 减少 PDF 积分 API
export const decreasePdfLimit = async (username: string, decreaseAmount: number) => {
  const options = createSignedRequestOptions('POST', '/api/decrease-pdf-limit', { username, decreaseAmount });
  
  // 获取JWT token用于认证
  const authToken = localStorage.getItem("authToken");
  
  const response = await fetchWithBlacklistCheck(`${API_BASE_URL}/decrease-pdf-limit`, {
    ...options,
    headers: {
      ...options.headers,
      ...(authToken && { "Authorization": `Bearer ${authToken}` }),
    },
  });

  const data = await response.json();
  
  if (!response.ok) {
    throw new Error(data.error || '减少 PDF 积分失败');
  }

  return data;
};

// 查询用户登录次数和 PDF 积分 API
export interface QueryUserLoginsPdfResponse {
  success: boolean;
  user: {
    id: string;
    username: string;
    remaining_logins: number;
    pdf_limit: number;
  };
  error?: string;
}

export const queryUserLoginsPdf = async (username: string, password: string): Promise<QueryUserLoginsPdfResponse> => {
  const options = createSignedRequestOptions('POST', '/api/query-user-logins-pdf', { username, password });
  const response = await fetchWithBlacklistCheck(`${API_BASE_URL}/query-user-logins-pdf`, options);

  const data = await response.json();
  
  return data;
};

// 获取留言列表 API
export interface Message {
  id: string;
  username: string;
  content: string;
  reply_content?: string | null;
  replied_at?: string | null;
  priority?: number | null; // 留言优先级，数字越小越靠前，1表示置顶
  created_at: string;
}

export interface GetMessagesResponse {
  success: boolean;
  messages: Message[];
  total: number;
  page: number;
  pageSize: number;
  totalPages: number;
  error?: string;
}

export const getMessages = async (page: number = 1, pageSize: number = 10): Promise<GetMessagesResponse> => {
  const options = createSignedRequestOptions('POST', '/api/get-messages', { page, pageSize });
  const response = await fetchWithBlacklistCheck(`${API_BASE_URL}/get-messages`, options);

  const data = await response.json();
  
  // 转换后端返回格式为前端期望格式
  if (data.success && data.data) {
    return {
      success: true,
      messages: data.data,
      total: data.pagination?.total || 0,
      page: data.pagination?.page || page,
      pageSize: data.pagination?.pageSize || pageSize,
      totalPages: data.pagination?.totalPages || 0
    };
  }
  
  return data;
};

// 添加留言 API
export interface AddMessageResponse {
  success: boolean;
  message?: string;
  error?: string;
}

export const addMessage = async (content: string, username: string): Promise<AddMessageResponse> => {
  const options = createSignedRequestOptions('POST', '/api/add-message', { content, username });
  const response = await fetchWithBlacklistCheck(`${API_BASE_URL}/add-message`, options);

  const data = await response.json();
  
  return data;
};

// 在线状态心跳上报（登录用户定时调用）
export const sendHeartbeat = async (username: string): Promise<{ success: boolean; count?: number; error?: string }> => {
  const options = createSignedRequestOptions('POST', '/api/heartbeat', { username });
  const response = await fetchWithBlacklistCheck(`${API_BASE_URL}/heartbeat`, options);

  return response.json();
};

// 获取实时在线人数（登录页轮询）
export const getOnlineCount = async (): Promise<{ success: boolean; count?: number; error?: string }> => {
  const options = createSignedRequestOptions('POST', '/api/online-count', {});
  const response = await fetchWithBlacklistCheck(`${API_BASE_URL}/online-count`, options);

  return response.json();
};

// 回复留言 API
export interface ReplyMessageResponse {
  success: boolean;
  message?: string;
  error?: string;
}

export const replyMessage = async (messageId: string, replyContent: string): Promise<ReplyMessageResponse> => {
  const options = createSignedRequestOptions('POST', '/api/get-messages', { action: 'replyMessage', messageId, replyContent });
  const adminToken = localStorage.getItem("adminToken");
  const response = await fetchWithBlacklistCheck(`${API_BASE_URL}/get-messages`, {
    ...options,
    headers: { ...options.headers, ...(adminToken && { 'Authorization': `Bearer ${adminToken}` }) }
  });

  const data = await response.json();

  return data;
};

// 删除留言 API
export interface DeleteMessageResponse {
  success: boolean;
  message?: string;
  error?: string;
}

export const deleteMessage = async (messageId: string): Promise<DeleteMessageResponse> => {
  const options = createSignedRequestOptions('POST', '/api/get-messages', { action: 'deleteMessage', messageId });
  const adminToken = localStorage.getItem("adminToken");
  const response = await fetchWithBlacklistCheck(`${API_BASE_URL}/get-messages`, {
    ...options,
    headers: { ...options.headers, ...(adminToken && { 'Authorization': `Bearer ${adminToken}` }) }
  });

  const data = await response.json();

  return data;
};

// 设置留言优先级 API
export interface SetPriorityResponse {
  success: boolean;
  message?: string;
  error?: string;
}

export const setPriority = async (messageId: string, priority: number | null): Promise<SetPriorityResponse> => {
  const options = createSignedRequestOptions('POST', '/api/get-messages', { action: 'setPriority', messageId, priority });
  const adminToken = localStorage.getItem("adminToken");
  const response = await fetchWithBlacklistCheck(`${API_BASE_URL}/get-messages`, {
    ...options,
    headers: { ...options.headers, ...(adminToken && { 'Authorization': `Bearer ${adminToken}` }) }
  });

  const data = await response.json();

  return data;
};
