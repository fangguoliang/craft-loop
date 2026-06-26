// 原始需求（用户提的）
//
// 1. 用户在浏览器中打开一个终端标签页
// 2. 用户可以输入命令并看到输出
// 3. 用户可以调整终端窗口大小
// 4. 用户可以关闭终端
// 5. 浏览器断网后，终端 session 应该保留（不杀死进程），30 分钟后才过期
// 6. 浏览器重连后，可以恢复之前的 session 并看到断网期间的历史输出
// 7. 用户打开多个标签页时，每个标签页有独立的 session

import { WebSocket } from 'ws';

interface TerminalSession {
  id: string;
  agentId: string;
  createdAt: number;
  state: 'active' | 'paused';
  outputBuffer: string[]; // 暂停状态下的输出缓冲
}

const sessions = new Map<string, TerminalSession>();
const wsToSession = new Map<WebSocket, string>();
const agentRegistry = new Map<string, { ws: WebSocket; id: string }>();
// 会话过期超时句柄（30 分钟）
const sessionTimeouts = new Map<string, NodeJS.Timeout>();
const SESSION_TIMEOUT_MS = 30 * 60 * 1000; // 30 分钟

export function createTerminalSession(ws: WebSocket, agentId: string) {
  const sessionId = crypto.randomUUID();
  const agent = agentRegistry.get(agentId);

  if (!agent) {
    ws.send(JSON.stringify({ type: 'error', payload: { message: 'Agent not found' } }));
    return;
  }

  const session: TerminalSession = {
    id: sessionId,
    agentId,
    createdAt: Date.now(),
    state: 'active',
    outputBuffer: [],
  };

  sessions.set(sessionId, session);
  wsToSession.set(ws, sessionId);

  agent.ws.send(JSON.stringify({
    type: 'session:create',
    payload: { sessionId },
  }));

  ws.send(JSON.stringify({
    type: 'session:created',
    payload: { sessionId },
  }));
}

export function handleTerminalInput(ws: WebSocket, data: { sessionId: string; input: string }) {
  const session = sessions.get(data.sessionId);
  if (!session) return;

  const agent = agentRegistry.get(session.agentId);
  if (!agent) return;

  agent.ws.send(JSON.stringify({
    type: 'session:input',
    payload: { sessionId: data.sessionId, input: data.input },
  }));
}

export function handleTerminalResize(ws: WebSocket, data: { sessionId: string; cols: number; rows: number }) {
  const session = sessions.get(data.sessionId);
  if (!session) return;

  const agent = agentRegistry.get(session.agentId);
  if (!agent) return;

  agent.ws.send(JSON.stringify({
    type: 'session:resize',
    payload: { sessionId: data.sessionId, cols: data.cols, rows: data.rows },
  }));
}

export function handleTerminalClose(ws: WebSocket, data: { sessionId: string }) {
  const session = sessions.get(data.sessionId);
  if (!session) return;

  const agent = agentRegistry.get(session.agentId);
  if (agent) {
    agent.ws.send(JSON.stringify({
      type: 'session:close',
      payload: { sessionId: data.sessionId },
    }));
  }

  // 清除过期超时定时器（如果存在）
  const timeout = sessionTimeouts.get(data.sessionId);
  if (timeout) {
    clearTimeout(timeout);
    sessionTimeouts.delete(data.sessionId);
  }

  sessions.delete(data.sessionId);
  wsToSession.delete(ws);
}

// 当 agent 返回数据时
export function handleAgentOutput(agentId: string, data: { sessionId: string; output: string }) {
  const session = sessions.get(data.sessionId);
  if (!session) return;

  // 如果 session 处于 paused 状态，缓冲输出以便后续回放
  if (session.state === 'paused') {
    session.outputBuffer.push(data.output);
    return;
  }

  // 找到对应的 WebSocket 连接
  for (const [ws, sid] of wsToSession.entries()) {
    if (sid === data.sessionId) {
      ws.send(JSON.stringify({
        type: 'session:output',
        payload: { output: data.output },
      }));
      break;
    }
  }
}

// WebSocket 连接关闭时 - 暂停 session，不立即关闭
export function handleBrowserDisconnect(ws: WebSocket) {
  const sessionId = wsToSession.get(ws);
  if (sessionId) {
    const session = sessions.get(sessionId);
    if (session) {
      // 标记 session 为 paused 状态
      session.state = 'paused';

      // 通知 agent 暂停 session（不关闭）
      const agent = agentRegistry.get(session.agentId);
      if (agent) {
        agent.ws.send(JSON.stringify({
          type: 'session:pause',
          payload: { sessionId },
        }));
      }

      // 设置 30 分钟超时以过期 session
      const timeout = setTimeout(() => {
        console.log(`Session ${sessionId} 因 30 分钟无活动而过期`);
        // 清理过期的 session
        sessions.delete(sessionId);
        wsToSession.delete(ws);
        sessionTimeouts.delete(sessionId);
      }, SESSION_TIMEOUT_MS);

      sessionTimeouts.set(sessionId, timeout);
    }
  }
}

// 浏览器重连时恢复 session
export function handleSessionResume(ws: WebSocket, data: { sessionId: string }) {
  const session = sessions.get(data.sessionId);
  if (!session) {
    ws.send(JSON.stringify({ type: 'error', payload: { message: 'Session not found' } }));
    return;
  }

  // 清除过期超时定时器（如果存在）
  const timeout = sessionTimeouts.get(data.sessionId);
  if (timeout) {
    clearTimeout(timeout);
    sessionTimeouts.delete(data.sessionId);
  }

  wsToSession.set(ws, data.sessionId);
  session.state = 'active';

  // 回放断网期间累积的缓冲输出
  if (session.outputBuffer.length > 0) {
    const bufferedOutput = session.outputBuffer.join('');
    ws.send(JSON.stringify({
      type: 'session:output',
      payload: { output: bufferedOutput },
    }));
    // 回放后清空缓冲
    session.outputBuffer = [];
  }

  // 通知 agent 恢复 session
  const agent = agentRegistry.get(session.agentId);
  if (agent) {
    agent.ws.send(JSON.stringify({
      type: 'session:resume',
      payload: { sessionId: data.sessionId },
    }));
  }

  ws.send(JSON.stringify({
    type: 'session:resumed',
    payload: { sessionId: data.sessionId },
  }));
}
