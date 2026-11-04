/**
 * dsh-approval-card — 宿主半边。
 *
 * 功能全部在浏览器侧（见 client.js）：审批由官方 `@deepseek-ai/dsh-client-ui-approval`
 * 登记到 `uiSession.sessionStatus`，客户端插件读那份快照、调 `interaction.answer()` 作答。
 *
 * 宿主侧**不注册任何审批能力**，因此不会参与 `approval/request` 的 waterfall 作答。
 * 这是刻意设计：插件出问题最多是"卡片不出现"，官方审批卡照常工作，
 * 不会出现"装了这个插件之后审批彻底没有 UI"的情况。
 *
 * 默认什么也不做。只有以 `DSH_APPROVAL_CARD_DEBUG=1` 启动 DSH 时，才注册
 * POST /dsh-approval-card/report，把浏览器侧的自检回贴追加到
 * ~/.dsh/approval-card-debug.log——用于没有 DevTools 时排查问题。
 */
import { appendFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'

const DEBUG = process.env.DSH_APPROVAL_CARD_DEBUG === '1'
const LOG_PATH = join(homedir(), '.dsh', 'approval-card-debug.log')
const ROUTE = '/dsh-approval-card/report'

/**
 * 追加一行调试日志；写不进去不影响任何功能。
 * @param text - 日志正文
 */
function log(text) {
  appendFile(LOG_PATH, `${new Date().toISOString()} ${text}\n`).catch(() => {
    /* 调试日志写不进去不影响功能 */
  })
}

/**
 * 接收浏览器侧的自检回贴（仅在调试模式下注册）。
 * @param req - node:http 请求
 * @param res - node:http 响应
 */
async function handleReport(req, res) {
  let body = ''
  try {
    for await (const chunk of req) body += chunk
  } catch (error) {
    body = `<unreadable: ${String(error)}>`
  }
  log(`client-report ${body.slice(0, 4000)}`)
  res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' })
  res.end('ok')
}

/**
 * 插件入口。
 * @param ctx - 宿主 Cordis 上下文
 */
export function apply(ctx) {
  if (!DEBUG) return
  log('host-apply (debug mode)')
  try {
    ctx.inject(['webServer'], (webCtx) => {
      try {
        webCtx.effect(
          () => webCtx.webServer.register({ kind: 'prefix', path: ROUTE, handler: handleReport }),
          'approval-card: debug report route',
        )
        log('report-route registered')
      } catch (error) {
        log(`report-route-failed ${String(error)}`)
      }
    })
  } catch (error) {
    log(`report-inject-failed ${String(error)}`)
  }
}
