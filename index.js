/**
 * dsh-proof — 「做过才说」
 *
 * 一个 agent 最容易犯的错：没做完，就说做完了。
 * 它检查的不是性格，是「你刚才说做完了」和「你到底有没有留下证据」对不上。
 *
 * 本插件提供三样东西：
 *   1. 一条常驻的提示词规则（告诉模型：说完成之前先 proof）。
 *   2. 一个 `proof` 工具：做成一件事就把结果记下来（可带证据）。
 *   3. 一个 `proof_status` 工具：看最近记了什么。
 * 另有可选的提醒：如果这一轮里既没调用 proof、回复里又出现了完成类措辞，
 * 下一轮会给模型补一句「你上一条说完成了，但没有留痕」。
 *
 * 设计原则（这条插件本身踩过坑）：
 *   - 任何一处失败都只记录日志，绝不让宿主进程挂掉。
 *   - 不硬编码任何路径、端口、账号；全部走 cordis.patch.yml 的 config。
 */

const DEFAULT_CLAIM_WORDS = [
  '已修复', '已改好', '已经修好', '搞定', '弄好了', '改好了', '装好了',
  '删掉了', '删除了', '下好了', '跑通了', '通过了', '完成了', '部署好了',
  'done', 'fixed', 'finished', 'deployed'
]

import { randomUUID } from 'node:crypto'

const RULE = `## 说「做完了」之前先留痕

你要说某件事已经完成、已修好、已装好、已删除、已下载完成时，先调用 \`proof\` 工具把结果记下来：
记什么就写什么（文件路径、命令、返回码、行号），不要写形容词。

- 没有留痕就不要用完成时。改成「我试了 X，结果是 Y」，或者直接说「还没做」。
- 记不清有没有做过时，调用 \`proof_status\` 查一下，别凭印象回答。
- 用户问「你确定吗」时，先查留痕，再回答。`

function safeLog(ctx, level, message) {
  try {
    if (ctx && typeof ctx.logger === 'function') {
      const logger = ctx.logger('proof')
      if (logger && typeof logger[level] === 'function') logger[level](message)
      return
    }
  } catch { /* 日志失败也不能影响主流程 */ }
  try { console.log('[proof] ' + message) } catch { /* ignore */ }
}

function nowText() {
  try { return new Date().toISOString() } catch { return String(Date.now()) }
}

// cordis 在调用 apply 之前会等这些服务就绪；不声明的话，
// apply 时 ctx.systemPrompt / ctx.tools 可能还不存在，注册会被静默跳过。
export const inject = ['systemPrompt', 'tools']

export function apply(ctx, config) {
  const cfg = Object.assign({
    minGapMinutes: 30,
    remind: true,
    maxRecords: 200,
    claimWords: DEFAULT_CLAIM_WORDS
  }, config || {})

  const state = {
    records: [],
    lastProofAt: 0,
    lastRemindAt: 0,
    claims: 0,
    checks: 0
  }

  // ---- 1. 常驻规则 ----------------------------------------------------
  try {
    if (ctx && ctx.systemPrompt && typeof ctx.systemPrompt.section === 'function') {
      ctx.systemPrompt.section({ name: 'proof:rule', order: 12000, text: RULE })
    } else {
      safeLog(ctx, 'warn', 'systemPrompt 不可用，跳过提示词规则')
    }
  } catch (error) {
    safeLog(ctx, 'warn', '注册提示词规则失败：' + (error && error.message))
  }

  // ---- 2. 工具 --------------------------------------------------------
  const toolDefinitions = [
    {
      name: 'proof',
      description: 'Record that something was actually done, with evidence. Call this BEFORE telling the user a task is finished, fixed, installed, or deleted.',
      parameters: {
        what: { type: 'string', required: true, description: 'What was done, in one short sentence.' },
        evidence: { type: 'string', description: 'How you know: file path, command, exit code, line numbers, URL.' }
      },
      output: {
        schema: {
          type: 'object',
          properties: {
            ok: { type: 'boolean' },
            recordedAt: { type: 'string' },
            total: { type: 'integer' }
          },
          additionalProperties: true
        },
        render: (_args, value) => [{ type: 'text', text: '已留痕（共 ' + String(value && value.total) + ' 条）' }]
      },
      execute(args) {
        const record = {
          at: nowText(),
          what: String((args && args.what) || '').slice(0, 400),
          evidence: String((args && args.evidence) || '').slice(0, 1200)
        }
        state.records.push(record)
        if (state.records.length > cfg.maxRecords) state.records.splice(0, state.records.length - cfg.maxRecords)
        state.lastProofAt = Date.now()
        safeLog(ctx, 'info', '留痕：' + record.what)
        return { ok: true, recordedAt: record.at, total: state.records.length }
      }
    },
    {
      name: 'proof_status',
      description: 'List what has been recorded with proof recently. Use it before answering whether something was done.',
      parameters: {
        limit: { type: 'integer', description: 'How many records to return, default 10.' }
      },
      output: {
        schema: {
          type: 'object',
          properties: {
            total: { type: 'integer' },
            items: { type: 'array', items: { type: 'object', additionalProperties: true } }
          },
          additionalProperties: true
        },
        render: (_args, value) => {
          const items = (value && value.items) || []
          if (!items.length) return [{ type: 'text', text: '没有任何留痕。' }]
          const lines = items.map((item) => '- ' + item.at + ' ' + item.what + (item.evidence ? '（' + item.evidence + '）' : ''))
          return [{ type: 'text', text: lines.join('\n') }]
        }
      },
      execute(args) {
        const limit = Math.max(1, Math.min(50, Number((args && args.limit) || 10)))
        return { total: state.records.length, items: state.records.slice(-limit) }
      }
    }
  ]

  try {
    if (ctx && ctx.tools && typeof ctx.tools.register === 'function') {
      for (const definition of toolDefinitions) {
        try { ctx.tools.register(definition) } catch (error) {
          safeLog(ctx, 'warn', '注册工具 ' + definition.name + ' 失败：' + (error && error.message))
        }
      }
    } else {
      safeLog(ctx, 'warn', 'tools 不可用，跳过工具注册')
    }
  } catch (error) {
    safeLog(ctx, 'warn', '工具注册整体失败：' + (error && error.message))
  }

  // ---- 3. 可选提醒：说了完成但没留痕 --------------------------------
  // 在 agent/pre-step（waterfall）里扫上一条助手消息；命中就注入一句提醒，
  // 让下一轮带着「你上一条说完成了，但没有留痕」继续。任何异常都不外抛。
  function textOfMessage(message) {
    try {
      const content = message && message.content
      if (typeof content === 'string') return content
      if (Array.isArray(content)) {
        return content
          .filter((part) => part && typeof part.text === 'string')
          .map((part) => part.text)
          .join('\n')
      }
    } catch { /* ignore */ }
    return ''
  }

  function auditDecision(decision) {
    state.checks += 1
    const messages = (decision && decision.messages) || []
    if (!Array.isArray(messages) || !messages.length) return ''
    let last = null
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      const message = messages[index]
      if (message && message.role === 'assistant') { last = message; break }
    }
    if (!last) return ''
    const text = textOfMessage(last)
    if (!text) return ''
    const gap = Date.now() - state.lastProofAt
    if (gap < cfg.minGapMinutes * 60 * 1000) return ''
    const hit = cfg.claimWords.filter((word) => word && text.includes(word))
    if (!hit.length) return ''
    state.claims += 1
    if (Date.now() - state.lastRemindAt < cfg.minGapMinutes * 60 * 1000) return ''
    state.lastRemindAt = Date.now()
    safeLog(ctx, 'info', '发现无留痕的完成措辞：' + hit.slice(0, 3).join('/'))
    return '【提醒】你上一条回复里说到了「' + hit[0] + '」，但那之后没有任何 proof 留痕。' +
      '如果确实做了，先调用 proof 记下证据；如果没做，请更正说法。'
  }

  try {
    if (cfg.remind && ctx && typeof ctx.on === 'function') {
      ctx.on('agent/pre-step', function proofPreStep(decision, next) {
        try {
          const reminder = auditDecision(decision)
          const agent = decision && decision.agent
          if (reminder && agent && typeof agent.inject === 'function') {
            // DSH v4 会话校验要求消息带 producer-owned 的 source（kind 非空且不是 plugin），
            // 以及 id；漏了会在下次加载会话时整份日志被判 corrupt。
            Promise.resolve(agent.inject({
              id: randomUUID(),
              role: 'user',
              content: [{ type: 'text', text: reminder }],
              source: { kind: 'dsh-proof' }
            }))
              .catch((error) => safeLog(ctx, 'warn', '注入提醒失败：' + (error && error.message)))
          }
        } catch (error) {
          safeLog(ctx, 'warn', '审计失败：' + (error && error.message))
        }
        return typeof next === 'function' ? next() : undefined
      })
    }
  } catch (error) {
    safeLog(ctx, 'warn', '挂载 pre-step 失败：' + (error && error.message))
  }
}
