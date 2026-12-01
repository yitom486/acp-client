import { describe, expect, it, afterEach } from 'vitest'
import { agent, client, methods, RequestError } from '@agentclientprotocol/sdk'
import {
  isTransientAcpTransportError,
  isAuthenticationRequired,
  restoreOrCreateAcpSession,
} from './session-open'

const liveConnections: Array<{ close: () => void }> = []

afterEach(() => {
  while (liveConnections.length > 0) {
    try {
      liveConnections.pop()?.close()
    } catch {
      // 忽略竞态关闭
    }
  }
})

it('only removes MCP on an explicit opt-out and reports the downgrade', async () => {
  const calls: Array<Record<string, unknown>> = []
  const result = await restoreOrCreateAcpSession({
    request: async (_method, params) => {
      calls.push(params as Record<string, unknown>)
      if (calls.length === 1) throw new Error('mount rejected')
      return { sessionId: 'explicitly-toolless' }
    },
    cwd: '/workspace', resumeSessionId: null, resumeSupported: false, loadSupported: false,
    mcpServers: [{ name: 'host' }], preserveMcpOnRetry: false, log: () => undefined,
  })
  expect(calls[1]?.mcpServers).toEqual([])
  expect(result.mcpServersAccepted).toBe(false)
})

it('does not duplicate session/new after an ambiguous transport failure with MCP', async () => {
  let calls = 0
  await expect(restoreOrCreateAcpSession({
    request: async () => { ++calls; throw new Error('ACP connection closed') },
    cwd: '/workspace', resumeSessionId: null, resumeSupported: false, loadSupported: false,
    mcpServers: [{ name: 'host' }], log: () => undefined,
  })).rejects.toThrow('connection closed')
  expect(calls).toBe(1)
})

it('preserves the requested operation when authentication is required', async () => {
  for (const resumeSessionId of [null, 'existing-session']) {
    const calls: string[] = []
    await expect(restoreOrCreateAcpSession({
      request: async (method) => {
        calls.push(method)
        throw RequestError.authRequired()
      },
      cwd: '/workspace', resumeSessionId, resumeSupported: true, loadSupported: true,
      mcpServers: [{ name: 'host' }], log: () => undefined,
    })).rejects.toMatchObject({ code: -32000 })
    expect(calls).toEqual([resumeSessionId ? 'session/resume' : 'session/new'])
  }
})

it('bounds optional recovered tool outputs without accepting arbitrary fields', async () => {
  const result = await restoreOrCreateAcpSession({
    request: async () => ({ sessionId: 'old', _meta: { toolOutputRecovery: { outputs: [
      { toolCallId: 'too-big', text: 'x'.repeat(128 * 1024 + 1) },
      { toolCallId: 'valid', text: 'kept', extra: 'discard' },
      { toolCallId: 123, text: 'invalid id' },
    ] } } }),
    cwd: '/workspace', resumeSessionId: 'old', resumeSupported: true, loadSupported: false, log: () => undefined,
  })
  expect(result.recoveredToolOutputs).toEqual([{ toolCallId: 'valid', text: 'kept' }])
  expect(isAuthenticationRequired('MCP authentication required')).toBe(false)
  expect(isAuthenticationRequired('Authentication required')).toBe(true)
})

/**
 * SDK 原生 request 源：内存对接的 ClientConnection.agent.request。
 * fake Agent 用 onRequest 注册 resume/load/new，不走 stdio。
 */
function setupSdkRequest(handlers: {
  onResume?: () => unknown
  onLoad?: () => unknown
  onNew?: () => unknown
}): { request: (method: string, params?: unknown) => Promise<unknown>; calls: string[] } {
  const calls: string[] = []
  const appAgent = agent({ name: 'fake' })
  appAgent.onRequest(methods.agent.session.resume, async () => {
    calls.push('session/resume')
    if (!handlers.onResume) throw RequestError.methodNotFound('session/resume')
    return handlers.onResume() as never
  })
  appAgent.onRequest(methods.agent.session.load, async () => {
    calls.push('session/load')
    if (!handlers.onLoad) throw RequestError.methodNotFound('session/load')
    return handlers.onLoad() as never
  })
  appAgent.onRequest(methods.agent.session.new, async () => {
    calls.push('session/new')
    if (!handlers.onNew) throw RequestError.methodNotFound('session/new')
    return handlers.onNew() as never
  })
  const appClient = client({ name: 'acp-test' })
  const clientConn = appClient.connect(appAgent)
  liveConnections.push(clientConn)
  return {
    calls,
    request: (method, params) => clientConn.agent.request<unknown, unknown>(method, params),
  }
}

describe('isTransientAcpTransportError（SDK 错误类型）', () => {
  it('连接关闭与超时可重试', () => {
    expect(isTransientAcpTransportError(new Error('ACP connection closed'))).toBe(true)
    expect(isTransientAcpTransportError(new Error('请求超时: session/resume'))).toBe(true)
  })

  it('协议层拒绝不可重试', () => {
    expect(isTransientAcpTransportError(RequestError.requestCancelled())).toBe(false)
    expect(isTransientAcpTransportError(RequestError.methodNotFound('session/resume'))).toBe(false)
    expect(isTransientAcpTransportError(RequestError.invalidParams())).toBe(false)
    expect(isTransientAcpTransportError(new Error('session not found'))).toBe(false)
  })
})

describe('restoreOrCreateAcpSession（SDK 内存对接）', () => {
  it('prefers session/resume when supported', async () => {
    const sdk = setupSdkRequest({
      onResume: () => ({}),
      onLoad: () => {
        throw new Error('unexpected session/load')
      },
      onNew: () => {
        throw new Error('unexpected session/new')
      },
    })

    const result = await restoreOrCreateAcpSession({
      request: sdk.request,
      cwd: '/ws',
      resumeSessionId: 'old-1',
      resumeSupported: true,
      loadSupported: true,
      retryDelayMs: 0,
      log: () => undefined,
    })

    expect(result.restoreMethod).toBe('resume')
    expect(result.sessionRestored).toBe(true)
    expect(result.sessionId).toBe('old-1')
    expect(sdk.calls).toEqual(['session/resume'])
  })

  it('retries resume on transient close then falls back to load', async () => {
    let resumeTries = 0
    const sdk = setupSdkRequest({
      onResume: () => {
        resumeTries += 1
        throw new Error('ACP connection closed')
      },
      onLoad: () => ({ configOptions: [] }),
    })

    const suppress: boolean[] = []
    const result = await restoreOrCreateAcpSession({
      request: sdk.request,
      cwd: '/ws',
      resumeSessionId: 'old-1',
      resumeSupported: true,
      loadSupported: true,
      retryDelayMs: 0,
      onSuppressUpdates: (v) => suppress.push(v),
      log: () => undefined,
    })

    expect(resumeTries).toBe(2)
    expect(result.restoreMethod).toBe('load')
    expect(result.sessionRestored).toBe(true)
    expect(result.restoreAttempts[0]).toMatchObject({ method: 'resume', ok: false, tries: 2 })
    expect(result.restoreAttempts[1]).toMatchObject({ method: 'load', ok: true, tries: 1 })
    expect(suppress).toEqual([true, false])
  })

  it('falls back to session/new with failed attempts recorded', async () => {
    const sdk = setupSdkRequest({
      onResume: () => {
        throw RequestError.methodNotFound('session/resume')
      },
      onLoad: () => {
        throw new Error('session not found')
      },
      onNew: () => ({ sessionId: 'brand-new' }),
    })

    const result = await restoreOrCreateAcpSession({
      request: sdk.request,
      cwd: '/ws',
      resumeSessionId: '01a04ca7-dead',
      resumeSupported: true,
      loadSupported: true,
      retryDelayMs: 0,
      log: () => undefined,
    })

    expect(result.restoreMethod).toBe('new')
    expect(result.sessionRestored).toBe(false)
    expect(result.sessionId).toBe('brand-new')
    expect(result.requestedSessionId).toBe('01a04ca7-dead')
    // 协议层拒绝不重试，各 1 次
    expect(result.restoreAttempts).toEqual([
      expect.objectContaining({ method: 'resume', ok: false, tries: 1 }),
      expect.objectContaining({ method: 'load', ok: false, tries: 1 }),
    ])
  })

  it('skips restore and creates new when no resume id', async () => {
    const sdk = setupSdkRequest({
      onNew: () => ({ sessionId: 'n1' }),
    })

    const result = await restoreOrCreateAcpSession({
      request: sdk.request,
      cwd: '/ws',
      resumeSessionId: null,
      resumeSupported: true,
      loadSupported: true,
      retryDelayMs: 0,
      log: () => undefined,
    })

    expect(result).toMatchObject({
      sessionId: 'n1',
      restoreMethod: 'new',
      sessionRestored: false,
    })
    expect(sdk.calls).toEqual(['session/new'])
  })

  it('records vi.fn call shape for resume params', async () => {
    const seen: unknown[] = []
    const appAgent = agent({ name: 'fake-params' })
    appAgent.onRequest(methods.agent.session.resume, async (ctx) => {
      seen.push(ctx.params)
      return {}
    })
    const appClient = client({ name: 'acp-test' })
    const clientConn = appClient.connect(appAgent)
    liveConnections.push(clientConn)

    await restoreOrCreateAcpSession({
      request: (method, params) => clientConn.agent.request<unknown, unknown>(method, params),
      cwd: '/ws',
      resumeSessionId: 'old-9',
      resumeSupported: true,
      loadSupported: false,
      retryDelayMs: 0,
      log: () => undefined,
    })

    expect(seen).toHaveLength(1)
    expect(seen[0]).toMatchObject({ sessionId: 'old-9', cwd: '/ws' })
  })

  it('session/new 默认保留 MCP 配置重试一次，成功则继续', async () => {
    const seen: unknown[] = []
    let calls = 0
    const result = await restoreOrCreateAcpSession({
      request: async (method, params) => {
        if (method === 'session/new') {
          calls += 1
          seen.push(params)
          if (calls === 1) throw new Error('MCP mount boom')
          return { sessionId: 'n2' }
        }
        throw new Error(`unexpected ${method}`)
      },
      cwd: '/ws',
      resumeSessionId: null,
      resumeSupported: false,
      loadSupported: false,
      mcpServers: [{ type: 'http', name: 'host-mcp', url: 'http://x' }],
      retryDelayMs: 0,
      log: () => undefined,
    })

    expect(result.mcpServersAccepted).toBe(true)
    expect(result.sessionId).toBe('n2')
    expect(result.restoreMethod).toBe('new')
    expect(calls).toBe(2)
    expect(seen[1]).toMatchObject({ mcpServers: [{ name: 'host-mcp' }] })
  })

  it('session/new 保留 MCP 重试仍失败时返回原错', async () => {
    const first = new Error('first boom')
    let calls = 0
    await expect(
      restoreOrCreateAcpSession({
        request: async (method) => {
          if (method === 'session/new') {
            calls += 1
            if (calls === 1) throw first
            throw new Error('second boom')
          }
          throw new Error(`unexpected ${method}`)
        },
        cwd: '/ws',
        resumeSessionId: null,
        resumeSupported: false,
        loadSupported: false,
        mcpServers: [{ type: 'http', name: 'host-mcp', url: 'http://x' }],
        retryDelayMs: 0,
        log: () => undefined,
      }),
    ).rejects.toBe(first)
    expect(calls).toBe(2)
  })

  it('恢复建新同样保留 MCP 配置重试', async () => {
    let newCalls = 0
    const seenNewParams: unknown[] = []
    const sdk = setupSdkRequest({
      onResume: () => {
        throw new Error('session not found')
      },
      onLoad: () => {
        throw new Error('session not found')
      },
      onNew: () => {
        newCalls += 1
        if (newCalls === 1) throw new Error('MCP mount boom')
        return { sessionId: 'recovered' }
      },
    })

    const result = await restoreOrCreateAcpSession({
      request: async (method, params) => {
        if (method === 'session/new') seenNewParams.push(params)
        return sdk.request(method, params)
      },
      cwd: '/ws',
      resumeSessionId: 'old-1',
      resumeSupported: true,
      loadSupported: true,
      mcpServers: [{ type: 'http', name: 'host-mcp', url: 'http://x', headers: [] }],
      retryDelayMs: 0,
      log: () => undefined,
    })

    expect(result.sessionId).toBe('recovered')
    expect(result.restoreMethod).toBe('new')
    expect(newCalls).toBe(2)
    expect(seenNewParams[1]).toMatchObject({ mcpServers: [{ name: 'host-mcp' }] })
  })

  it('顶层 models 方言合成 model 选项（恢复建新路径）', async () => {
    const sdk = setupSdkRequest({
      onResume: () => {
        throw new Error('session not found')
      },
      onLoad: () => {
        throw new Error('session not found')
      },
      onNew: () => ({ sessionId: 'dsh-1', models: ['d1', 'd2'] }),
    })

    const result = await restoreOrCreateAcpSession({
      request: sdk.request,
      cwd: '/ws',
      resumeSessionId: 'old-1',
      resumeSupported: true,
      loadSupported: true,
      retryDelayMs: 0,
      log: () => undefined,
    })

    expect(result.sessionId).toBe('dsh-1')
    const { parseAcpConfigOptions } = await import('../domain/session/config-options')
    const parsed = parseAcpConfigOptions(result.configOptions)
    expect(parsed.find((o) => o.configId === 'model')?.options?.map((o) => o.value)).toEqual([
      'd1',
      'd2',
    ])
  })

  it('load 返回顶层 models 同样合成（对象形 + currentModelId）', async () => {
    const sdk = setupSdkRequest({
      onResume: () => {
        throw new Error('session not found')
      },
      onLoad: () => ({
        sessionId: 'old-1',
        models: { availableModels: [{ id: 'a', name: 'A' }], currentModelId: 'a' },
      }),
    })

    const result = await restoreOrCreateAcpSession({
      request: sdk.request,
      cwd: '/ws',
      resumeSessionId: 'old-1',
      resumeSupported: true,
      loadSupported: true,
      retryDelayMs: 0,
      log: () => undefined,
    })

    expect(result.restoreMethod).toBe('load')
    const { parseAcpConfigOptions } = await import('../domain/session/config-options')
    const parsed = parseAcpConfigOptions(result.configOptions)
    expect(parsed.find((o) => o.configId === 'model')?.currentValue).toBe('a')
  })
})

describe('native resource session metadata', () => {
  for (const method of ['new','resume','load'] as const) it('passes native options through session/'+method, async () => {
    const calls: any[]=[];
    const result=await restoreOrCreateAcpSession({
      cwd:'/work',resumeSessionId:method==='new'?null:'old',resumeSupported:method==='resume',loadSupported:method==='load',
      mcpServers:[{name:'caller',command:'server',args:[],env:[]}],
      sessionMeta:{systemPrompt:{type:'preset',preset:'claude_code',append:'HOST'}},
      request:async (rpc,params)=>{calls.push({rpc,params});return {sessionId:'result'}},log:()=>{},
    });
    expect(result.nativeSessionAccepted).toBe(true);
    expect(result.mcpServersAccepted).toBe(true);
    expect(calls[0].rpc).toBe('session/'+method);
    expect(calls[0].params._meta.systemPrompt.append).toBe('HOST');
    expect(calls[0].params.mcpServers[0].name).toBe('caller');
    expect(calls[0].params.cwd).toBe('/work');
  });
});

it('does not retry a possibly-created native session on transport timeout', async () => {
  let calls=0;
  await expect(restoreOrCreateAcpSession({
    cwd:'/work',resumeSessionId:null,resumeSupported:false,loadSupported:false,
    sessionMeta:{systemPrompt:{append:'HOST'}},
    request:async()=>{calls++;throw new Error('ACP connection closed')},log:()=>{},
  })).rejects.toThrow('ACP connection closed');
  expect(calls).toBe(1);
});

it('adds _meta.toolsMode=ptc when codeMode is requested', async () => {
  const calls: Array<{ rpc: string; params: any }> = [];
  await restoreOrCreateAcpSession({
    cwd:'/work',resumeSessionId:null,resumeSupported:false,loadSupported:false,
    codeMode:true,
    request:async (rpc,params)=>{calls.push({rpc,params});return {sessionId:'s1'}},log:()=>{},
  });
  expect(calls[0].rpc).toBe('session/new');
  expect(calls[0].params._meta).toEqual({toolsMode:'ptc'});
});

it('leaves _meta off when codeMode is not requested', async () => {
  const calls: Array<{ rpc: string; params: any }> = [];
  await restoreOrCreateAcpSession({
    cwd:'/work',resumeSessionId:null,resumeSupported:false,loadSupported:false,
    request:async (rpc,params)=>{calls.push({rpc,params});return {sessionId:'s1'}},log:()=>{},
  });
  expect(calls[0].params._meta).toBeUndefined();
});

it('carries _meta.toolsMode on session/resume', async () => {
  const calls: Array<{ rpc: string; params: any }> = [];
  await restoreOrCreateAcpSession({
    cwd:'/work',resumeSessionId:'s0',resumeSupported:true,loadSupported:false,codeMode:true,
    request:async (rpc,params)=>{calls.push({rpc,params});return {sessionId:'s0'}},log:()=>{},
  });
  expect(calls[0].rpc).toBe('session/resume');
  expect(calls[0].params._meta).toEqual({toolsMode:'ptc'});
});

it('carries _meta.toolsMode on session/load', async () => {
  const calls: Array<{ rpc: string; params: any }> = [];
  await restoreOrCreateAcpSession({
    cwd:'/work',resumeSessionId:'s0',resumeSupported:false,loadSupported:true,codeMode:true,
    request:async (rpc,params)=>{calls.push({rpc,params});return {sessionId:'s0'}},log:()=>{},
  });
  expect(calls[0].rpc).toBe('session/load');
  expect(calls[0].params._meta).toEqual({toolsMode:'ptc'});
});

it('requires the original session in restore-only mode and never sends session/new', async () => {
  const methods: string[] = []
  await expect(restoreOrCreateAcpSession({
    cwd: '/work',
    resumeSessionId: 'original',
    resumeSupported: true,
    loadSupported: true,
    restorePolicy: 'restore-only',
    request: async method => {
      methods.push(method)
      if (method === 'session/resume') return { sessionId: 'different' }
      throw new Error('Session is missing')
    },
    log: () => undefined,
  })).rejects.toMatchObject({
    requestedSessionId: 'original',
    restoreAttempts: [
      { method: 'resume', ok: false, tries: 1 },
      { method: 'load', ok: false, tries: 1 },
    ],
  })
  expect(methods).toEqual(['session/resume', 'session/load'])
})

describe('plugin classifyError hook in session-open', () => {
  it('stops restore/fallback immediately on vendor auth_required error', async () => {
    const calls: string[] = []
    await expect(
      restoreOrCreateAcpSession({
        cwd: '/work',
        resumeSessionId: 'old-1',
        resumeSupported: true,
        loadSupported: true,
        retryDelayMs: 0,
        classifyError: (error, ctx) =>
          ctx.method === 'session/resume' && String(error).includes('token vault locked')
            ? { kind: 'auth_required' }
            : undefined,
        request: async (method) => {
          calls.push(method)
          throw new Error('token vault locked')
        },
        log: () => undefined,
      }),
    ).rejects.toThrow('token vault locked')
    expect(calls).toEqual(['session/resume'])
  })

  it('retries vendor transient error and falls back cleanly on unsupported_meta preserving MCP', async () => {
    let resumeTries = 0
    const seenParams: Array<{ method: string; params: Record<string, unknown> }> = []
    const result = await restoreOrCreateAcpSession({
      cwd: '/work',
      resumeSessionId: 'old-1',
      resumeSupported: true,
      loadSupported: false,
      retryDelayMs: 0,
      mcpServers: [{ name: 'caller-mcp' }],
      sessionMeta: { customFlag: true },
      classifyError: (error) => {
        const msg = error instanceof Error ? error.message : String(error)
        if (msg.includes('vendor-busy')) return { kind: 'transient', retryable: true }
        if (msg.includes('vendor-rejects-meta')) return { kind: 'unsupported_meta' }
        return undefined
      },
      request: async (method, params) => {
        const record = params as Record<string, unknown>
        seenParams.push({ method, params: record })
        if (method === 'session/resume') {
          resumeTries += 1
          throw new Error('vendor-busy')
        }
        if (record._meta) {
          throw new Error('vendor-rejects-meta')
        }
        return { sessionId: 'new-1' }
      },
      log: () => undefined,
    })
    expect(resumeTries).toBe(2)
    expect(result.sessionId).toBe('new-1')
    expect(result.nativeSessionAccepted).toBe(false)
    expect(result.mcpServersAccepted).toBe(true)
    expect(seenParams.at(-1)?.params.mcpServers).toEqual([{ name: 'caller-mcp' }])
  })

  it('ignores throwing classifiers and falls back to default heuristics', async () => {
    const result = await restoreOrCreateAcpSession({
      cwd: '/work',
      resumeSessionId: null,
      resumeSupported: false,
      loadSupported: false,
      classifyError: () => {
        throw new Error('broken classifier')
      },
      request: async () => ({ sessionId: 'ok-1' }),
      log: () => undefined,
    })
    expect(result.sessionId).toBe('ok-1')
  })
})
