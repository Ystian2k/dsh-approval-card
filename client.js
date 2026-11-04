/**
 * dsh-approval-card — 浏览器侧。
 *
 * 目标：留在当前对话里，也能处理别的对话排队中的审批。
 *
 * 实现方式（关键取舍）：**不接管 `approval/request` waterfall**。
 *
 * 早先的做法是在插件根上下文 `remote.$on('approval/request', ...)` 并返回一个
 * 自己 resolve 的 Promise。waterfall 是「谁先作答谁赢」，于是官方
 * `@deepseek-ai/dsh-client-ui-approval` 的 composer 卡片永远拿不到这条请求；
 * 一旦我们的浮层因为 SPA 子树被替换、窗口被隐藏、渲染抛错而没能显示，
 * 这笔审批就变成**完全没有 UI**——只能等超时，表现为「审批根本出不来」。
 *
 * 现在的做法只读不抢：客户端 `uiSession` 服务把每个会话当前待处理的交互
 * 登记在 `uiSession.sessionStatus` 里（`{ running, pendingInteraction, completionUnread }`），
 * 官方的 PendingApproval / PendingQuestion 都在其中，自带 `answer()`。
 * 我们订阅这份快照，把「别的会话」的待审批渲染成浮层，点按钮时直接调
 * `pendingInteraction.answer('allowed-once' | 'rejected')`。
 *
 * 好处：
 *   · 官方审批卡照常出现，当前会话的流程与原生完全一致；
 *   · 本插件加载失败 / 服务名变了 / DOM 渲染出错，都只是浮层不出现，
 *     审批本身仍然由官方 UI 完成——不可能再把审批卡死。
 *
 * 呈现方式：注册进官方 `shell.overlay` 槽位，在屏幕右侧渲染卡片。
 * 位置、宽度、留白、字号、配色都在设置页（`settings.section`）里调，存 localStorage。
 * 不读别人的 DOM、不估算坐标——槽位已经替我们分配好空间。
 */

;(function () {
  'use strict'

  // 版本标记：每次部署改成 "v<文件 md5 前 8 位>"，日志里的 build= 就能直接对上磁盘文件，
  // 一眼看出窗口里跑的是不是最新一版（rewind 回退文件时也会立刻暴露）。
  const BUILD_TAG = 'v-card2'
  /** 每个页面实例一个随机标记：用来分辨日志到底来自几个窗口。 */
  const CLIENT_TAG = Math.random().toString(36).slice(2, 6)
  /** 自检回贴接口：宿主半边（index.js）在调试模式下注册（DSH_APPROVAL_CARD_DEBUG=1）。 */
  const REPORT_ROUTE = '/dsh-approval-card/report'
  /** 会话名取不到时的退化长度。 */
  const ID_CHARS = 8


  /**
   * 取会话展示名；列表快照拿不到时退回短 id。
   * @param sessions - 客户端 sessions 服务
   * @param sessionId - 会话标识
   * @returns 展示用标签
   */
  function labelOf(sessions, sessionId) {
    if (sessionId === undefined || sessionId === null) return '（无会话标识）'
    try {
      const row = sessions.list.getSnapshot().byId[sessionId]
      const title = row && (row.displayTitle ?? row.title)
      if (typeof title === 'string' && title !== '') return title
    } catch {
      /* 快照不可用时退回短 id */
    }
    return String(sessionId).slice(0, ID_CHARS)
  }


  /**
   * 把审批请求的 reason 变成一行文本。
   * reason 是宿主给的原话；displayReason 可能已经是本地化结构，只接受字符串。
   * @param interaction - 官方登记的待处理交互
   * @returns 展示用原因
   */
  function reasonOf(interaction) {
    if (typeof interaction.reason === 'string' && interaction.reason !== '') return interaction.reason
    if (typeof interaction.displayReason === 'string' && interaction.displayReason !== '') {
      return interaction.displayReason
    }
    return '宿主未提供原因'
  }

  /** 上次自检回贴的时间戳，用来节流。 */
  let reportAt = 0

  /**
   * 把当前状态贴回宿主日志（宿主半边只写日志，不参与审批）。
   * 目的是不需要 DevTools 也能看出浮层加载到哪一步、看见了什么。
   * @param text - 状态正文
   * @param force - 为 true 时忽略节流
   */
  function report(text, force) {
    // 控制台始终留一行（方便开发排查）；只有显式打开调试回贴时才发给宿主，
    // 发布版不产生任何网络请求。
    try {
      const line = `[dsh-approval-card] ${text}`
      if (/error/i.test(text)) console.warn(line)
      else console.debug(line)
    } catch {
      /* 控制台不可用就算了 */
    }
    if (!debugReportEnabled()) return
    const now = Date.now()
    if (force !== true && now - reportAt < 1000) return
    reportAt = now
    try {
      const sent = fetch(REPORT_ROUTE, { method: 'POST', body: text, keepalive: true })
      if (sent !== undefined && typeof sent.catch === 'function') sent.catch(() => {})
    } catch {
      /* 回贴失败不影响功能 */
    }
  }

  /**
   * 是否允许把自检信息回贴给宿主（调试用）。
   * 打开方式：localStorage.setItem('dsh-approval-card:debug', '1')，再刷新。
   * @returns 是否启用
   */
  function debugReportEnabled() {
    try {
      return window.localStorage.getItem('dsh-approval-card:debug') === '1'
    } catch {
      return false
    }
  }

  /**
   * 挂载浮层。所有失败都只影响浮层本身，不影响官方审批流程。
   * @param ctx - 插件根上下文
   */

  // factory 里拿到的 React（模块顶层没有 require）。
  let ReactRef = null
  const inject = ['uiSession', 'sessions', 'slots']

  /**
   * 插件入口：任何异常都只让浮层失效，绝不阻塞官方审批。
   * @param ctx - 插件根上下文
   */
  /**
   * 审批卡：注册到官方的 shell.overlay 槽位，固定贴在窗口右下角。
   * 位置与占位全部由宿主布局决定——窗口变宽、侧栏开合、审批接管都不会让它偏。
   */
  // —— 色相主题：同一套结构，只换主色 ——
  const ACCENTS = {
    amber: {
      name: '琥珀',
      accent: '#b8822c',
      ink: '#2b2620',
      dim: '#6f6862',
      bg: 'rgba(255,253,248,0.98)',
      border: 'rgba(184,130,44,0.35)',
      tint: 'rgba(184,130,44,0.14)',
      tintStrong: 'rgba(184,130,44,0.12)',
      ring: 'rgba(184,130,44,0.75)',
      line: 'rgba(43,38,32,0.16)',
      primary: '#1f1d1a',
      primaryDim: 'rgba(31,29,26,0.4)',
      soft: 'rgba(255,253,248,0.95)',
      edge: 'rgba(184,130,44,0.25)',
      swatch: '#b8822c',
    },
    blue: {
      name: '靛蓝',
      accent: '#2c6fb8',
      ink: '#16232f',
      dim: '#5d6b78',
      bg: 'rgba(248,252,255,0.98)',
      border: 'rgba(44,111,184,0.35)',
      tint: 'rgba(44,111,184,0.13)',
      tintStrong: 'rgba(44,111,184,0.11)',
      ring: 'rgba(44,111,184,0.75)',
      line: 'rgba(22,35,47,0.16)',
      primary: '#132334',
      primaryDim: 'rgba(19,35,52,0.4)',
      soft: 'rgba(248,252,255,0.95)',
      edge: 'rgba(44,111,184,0.25)',
      swatch: '#2c6fb8',
    },
    green: {
      name: '松绿',
      accent: '#2f7d4f',
      ink: '#1b2b22',
      dim: '#5f7068',
      bg: 'rgba(248,253,250,0.98)',
      border: 'rgba(47,125,79,0.35)',
      tint: 'rgba(47,125,79,0.13)',
      tintStrong: 'rgba(47,125,79,0.11)',
      ring: 'rgba(47,125,79,0.75)',
      line: 'rgba(27,43,34,0.16)',
      primary: '#16301f',
      primaryDim: 'rgba(22,48,31,0.4)',
      soft: 'rgba(248,253,250,0.95)',
      edge: 'rgba(47,125,79,0.25)',
      swatch: '#2f7d4f',
    },
    purple: {
      name: '紫藤',
      accent: '#7a52b3',
      ink: '#241c33',
      dim: '#6b6178',
      bg: 'rgba(252,250,255,0.98)',
      border: 'rgba(122,82,179,0.35)',
      tint: 'rgba(122,82,179,0.13)',
      tintStrong: 'rgba(122,82,179,0.11)',
      ring: 'rgba(122,82,179,0.75)',
      line: 'rgba(36,28,51,0.16)',
      primary: '#241a33',
      primaryDim: 'rgba(36,26,51,0.4)',
      soft: 'rgba(252,250,255,0.95)',
      edge: 'rgba(122,82,179,0.25)',
      swatch: '#7a52b3',
    },
    pink: {
      name: '樱粉',
      accent: '#c0607f',
      ink: '#33202a',
      dim: '#7a6470',
      bg: 'rgba(255,250,252,0.98)',
      border: 'rgba(192,96,127,0.35)',
      tint: 'rgba(192,96,127,0.13)',
      tintStrong: 'rgba(192,96,127,0.11)',
      ring: 'rgba(192,96,127,0.75)',
      line: 'rgba(51,32,42,0.16)',
      primary: '#3a1f2a',
      primaryDim: 'rgba(58,31,42,0.4)',
      soft: 'rgba(255,250,252,0.95)',
      edge: 'rgba(192,96,127,0.25)',
      swatch: '#c0607f',
    },
  }
  const HUE_ORDER = ['amber', 'blue', 'green', 'purple', 'pink']
  /** 把 #rrggbb 转成 rgba()，用于半透明的光晕。 */
  function rgbaOf(hex, alpha) {
    const value = String(hex || '').replace('#', '')
    if (value.length !== 6) return 'rgba(128,128,128,' + alpha + ')'
    const r = parseInt(value.slice(0, 2), 16)
    const g = parseInt(value.slice(2, 4), 16)
    const b = parseInt(value.slice(4, 6), 16)
    return 'rgba(' + r + ',' + g + ',' + b + ',' + alpha + ')'
  }

  function createShellBar(uiSession, sessions) {
  /** 提问卡：kind 不是 approval 的待办（官方 PendingQuestion，含 plan-review）。 */


  function createQuestionPane() {
    return function QuestionPane(props) {
      const fs = (props && props.fs) || 12
      const width = (props && props.width) || 340
      const theme = (props && props.theme) || ACCENTS.amber
      const fsSmall = Math.max(9, fs - 1)
      const fsTiny = Math.max(8, fs - 2)
      const React = ReactRef
      const interaction = props.interaction
      const [picked, setPicked] = React.useState({})
      const [custom, setCustom] = React.useState({})
      const [skipped, setSkipped] = React.useState({})
      const [busy, setBusy] = React.useState(false)
      const [error, setError] = React.useState('')
      const questions = Array.isArray(interaction.questions) ? interaction.questions : []

      const amber = theme.accent
      const ink = theme.ink
      const dim = theme.dim

      const toggle = (index, label, multi) => {
        setPicked((prev) => {
          const current = prev[index] || []
          let next
          if (multi) next = current.includes(label) ? current.filter((item) => item !== label) : current.concat([label])
          else next = [label]
          const merged = Object.assign({}, prev)
          merged[index] = next
          return merged
        })
        setSkipped((prev) => {
          if (!prev[index]) return prev
          const merged = Object.assign({}, prev)
          merged[index] = false
          return merged
        })
        setError('')
      }

      const skip = (index) => {
        setSkipped((prev) => {
          const merged = Object.assign({}, prev)
          merged[index] = !prev[index]
          return merged
        })
        setPicked((prev) => {
          const merged = Object.assign({}, prev)
          merged[index] = []
          return merged
        })
        setCustom((prev) => {
          const merged = Object.assign({}, prev)
          merged[index] = ''
          return merged
        })
        setError('')
      }

      const submit = () => {
        const answers = questions.map((question, index) => {
          const id = String(question && question.id ? question.id : 'q' + index)
          if (skipped[index]) return { id, selected: [] }
          const labels = (picked[index] || []).slice()
          const text = String(custom[index] || '').trim()
          const multi = question && question.multiSelect === true
          // 官方规则：填了自定义时，单选题 selected 置空；多选保留已选项。
          if (text === '') return { id, selected: labels }
          return { id, selected: multi ? labels : [], custom: text }
        })
        if (answers.length === 0) {
          setError('这道题没有选项')
          return
        }
        if (answers.some((item, index) => !skipped[index] && item.selected.length === 0 && !(item.custom && item.custom.length > 0))) {
          setError('还有题没答')
          return
        }
        setBusy(true)
        try {
          bumpStat('answers')
          const result = interaction.answer({ answers })
          if (result && typeof result.catch === 'function') {
            result.catch((cause) => {
              setBusy(false)
              setError(cause && cause.message ? cause.message : String(cause))
            })
          }
        } catch (cause) {
          setBusy(false)
          setError(cause && cause.message ? cause.message : String(cause))
        }
      }

      return React.createElement(
        'div',
        {
          style: {
            display: 'flex',
            flexDirection: 'column',
            gap: 6,
            width,
            maxWidth: 'calc(100vw - 32px)',
            padding: '10px 12px',
            boxSizing: 'border-box',
            borderRadius: 12,
            background: theme.bg,
            border: 'solid 1px ' + theme.border,
            boxShadow: '0 8px 28px rgba(0,0,0,0.18)',
            pointerEvents: 'auto',
          },
        },
        React.createElement(
          'div',
          { style: { display: 'flex', alignItems: 'center', gap: 6 } },
          React.createElement('span', {
            style: { width: 6, height: 6, borderRadius: '50%', background: amber, flexShrink: 0 },
          }),
          React.createElement('span', { style: { fontSize: fsSmall, color: amber, fontWeight: 600 } }, '需要回答'),
          React.createElement(
            'span',
            {
              title: props.label,
              style: {
                marginLeft: 'auto',
                maxWidth: 190,
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                whiteSpace: 'nowrap',
                fontSize: fsSmall,
                color: dim,
                userSelect: 'text',
                cursor: 'text',
              },
            },
            props.label,
          ),
        ),
        questions.map((question, index) => {
          const title = question && question.question ? question.question : ''
          const header = question && question.header ? question.header : ''
          const detail = question && typeof question.detail === 'string' ? question.detail : ''
          const multi = question && question.multiSelect === true
          const options = Array.isArray(question && question.options) ? question.options : []
          const chosen = picked[index] || []
          return React.createElement(
            'div',
            { key: String(index), style: { display: 'flex', flexDirection: 'column', gap: 4 } },
            header
              ? React.createElement('div', { style: { fontSize: fsSmall, color: amber } }, header)
              : null,
            React.createElement(
              'button',
              {
                type: 'button',
                disabled: busy,
                onClick: () => skip(index),
                style: {
                  alignSelf: 'flex-end',
                  fontSize: fsTiny,
                  padding: '0 6px',
                  borderRadius: 999,
                  border: 'solid 1px rgba(43,38,32,0.14)',
                  background: skipped[index]
                    ? theme.tint
                    : 'transparent',
                  color: skipped[index] ? amber : dim,
                  cursor: busy ? 'default' : 'pointer',
                },
              },
              skipped[index] ? '已跳过 · 点击取消' : '跳过这题',
            ),
            React.createElement(
              'div',
              { style: { fontSize: fs, color: ink, fontWeight: 500, lineHeight: Math.round(fs * 1.45) + 'px' } },
              title,
            ),
            detail
              ? React.createElement('div', {
                  style: {
                    marginTop: 2,
                    padding: '6px 8px',
                    borderRadius: 6,
                    background: 'rgba(43,38,32,0.05)',
                    fontSize: fsSmall,
                    lineHeight: '16px',
                    color: dim,
                    whiteSpace: 'pre-wrap',
                    maxHeight: 140,
                    overflowY: 'auto',
                  },
                }, detail)
              : null,
            options.length === 0
              ? React.createElement('div', { style: { fontSize: fsSmall, color: dim } }, '（无选项）')
              : options.map((option, optionIndex) => {
                  const label = option && option.label ? option.label : String(option)
                  const active = chosen.includes(label)
                  return React.createElement(
                    'button',
                    {
                      key: String(optionIndex),
                      type: 'button',
                      disabled: busy,
                      onClick: () => toggle(index, label, multi),
                      style: {
                        textAlign: 'left',
                        fontSize: fs,
                        padding: '4px 8px',
                        borderRadius: 6,
                        border: active ? 'solid 1px ' + theme.ring : 'solid 1px ' + theme.line,
                        background: active ? theme.tintStrong : 'transparent',
                        color: ink,
                        cursor: busy ? 'default' : 'pointer',
                      },
                    },
                    label,
                  )
                }),
            React.createElement(
              'input',
              {
                key: 'custom-' + String(index),
                type: 'text',
                value: custom[index] || '',
                placeholder: options.length === 0 ? '输入回答…' : '其他（自行填写）',
                disabled: busy,
                onMouseDown: (event) => event.stopPropagation(),
                onChange: (event) => {
                  const value = event && event.target ? event.target.value : ''
                  setCustom((prev) => {
                    const merged = Object.assign({}, prev)
                    merged[index] = value
                    return merged
                  })
                  setError('')
                },
                style: {
                  marginTop: 2,
                  width: '100%',
                  boxSizing: 'border-box',
                  fontSize: fs,
                  padding: '4px 8px',
                  borderRadius: 6,
                  border: 'solid 1px ' + theme.line,
                  background: '#fff',
                  color: ink,
                  outline: 'none',
                },
              },
            ),
          )
        }),
        error
          ? React.createElement('div', { style: { fontSize: fsSmall, color: '#b3261e' } }, error)
          : null,
        React.createElement(
          'div',
          { style: { display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 2 } },
          React.createElement(
            'button',
            {
              type: 'button',
              disabled: busy,
              onClick: submit,
              style: {
                fontSize: fs,
                padding: '4px 14px',
                borderRadius: 8,
                border: 'solid 1px ' + theme.primary,
                background: busy ? theme.primaryDim : theme.primary,
                color: '#fff',
                cursor: busy ? 'default' : 'pointer',
                fontWeight: 500,
              },
            },
            busy ? '提交中…' : '回答',
          ),
        ),
      )
    }
  }

    // 只创建一次：每次渲染都 createQuestionPane() 会换掉组件类型，React 卸载重挂，选中状态全丢。
    const QuestionPane = createQuestionPane()

    return function ShellBar() {
      const React = ReactRef
      const [rows, setRows] = React.useState([])
      const scrollRef = React.useRef ? React.useRef(null) : { current: null }
      const [overflowing, setOverflowing] = React.useState(false)
      const [settings, setSettings] = React.useState(readSettings())
      const fs = settings.fontSize
      const fsSmall = Math.max(9, fs - 1)
      const fsTiny = Math.max(8, fs - 2)
      React.useEffect(() => {
        const read = () => {
          const next = []
          try {
            const snapshot = uiSession.sessionStatus.getSnapshot()
            if (snapshot instanceof Map) {
              for (const [sessionId, status] of snapshot) {
                const interaction = status && status.pendingInteraction
                if (!interaction || interaction.answerable === false) continue
                next.push({ sessionId, interaction, label: labelOf(sessions, sessionId) })
              }
            }
          } catch {
            /* 读不到就当作没有待审批 */
          }
          setRows(next)
          const fresh = readSettings()
          setSettings((prev) => (JSON.stringify(prev) === JSON.stringify(fresh) ? prev : fresh))
        }
        read()
        let off = null
        try {
          off = uiSession.sessionStatus.subscribe?.(read) ?? null
        } catch {
          off = null
        }
        const timer = window.setInterval(read, 800)
        return () => {
          try {
            if (typeof off === 'function') off()
          } catch {
            /* 退订失败无所谓 */
          }
          window.clearInterval(timer)
        }
      }, [])
      React.useEffect(() => {
        const element = scrollRef.current
        if (!element) return undefined
        const check = () => {
          const over = element.scrollHeight > element.clientHeight + 2
          setOverflowing((prev) => (prev === over ? prev : over))
        }
        check()
        const timer = window.setInterval(check, 400)
        return () => window.clearInterval(timer)
      }, [rows.length])
      if (rows.length === 0) return null
      // 官方审批卡是浅色底 + 深色字：白米底、琥珀描边、深色实心主按钮。
      const theme = ACCENTS[settings.hue] || ACCENTS.amber
      const amber = theme.accent
      const ink = theme.ink
      const dim = theme.dim
      const card = {
        display: 'flex',
        flexDirection: 'column',
        gap: 6,
        width: settings.width,
        maxWidth: 'calc(100vw - 32px)',
        padding: '10px 12px',
        boxSizing: 'border-box',
        borderRadius: 12,
        background: theme.bg,
        border: 'solid 1px ' + theme.border,
        boxShadow: '0 8px 28px rgba(0,0,0,0.18)',
        pointerEvents: 'auto',
      }
      return React.createElement(
        'div',
        {
          style: {
            position: 'fixed',
            right: 16,
            top: '50%',
            transform: 'translateY(-50%)',
            width: settings.width,
            // 提到最大，压过鲸鱼挂件（它最高 32000）
            zIndex: 2147483647,
            display: 'flex',
            flexDirection: 'column',
            maxHeight: settings.maxHeightVh + 'vh',
            // 上下留白：滚到底时最后一条能停在鲸鱼与气泡上方（可在设置里调）
            paddingTop: settings.padTop,
            paddingBottom: settings.padBottom,
            boxSizing: 'border-box',

            overflowY: 'auto',
            overscrollBehavior: 'contain',
            pointerEvents: 'auto',
            ...(overflowing ? {
              WebkitMaskImage: `linear-gradient(to bottom, transparent 0, #000 ${settings.fadeTop}px, #000 calc(100% - ${settings.fadeBottom}px), transparent 100%)`,
              maskImage: `linear-gradient(to bottom, transparent 0, #000 ${settings.fadeTop}px, #000 calc(100% - ${settings.fadeBottom}px), transparent 100%)`,
            } : null),
          },
          ref: scrollRef,
        },
        React.createElement(
          'div',
          {
            style: {
              display: 'flex',
              flexDirection: 'column',
              gap: 8,
              marginTop: 'auto',
              marginBottom: 'auto',
              width: '100%',
              paddingBlock: 2,
            },
          },
        rows.length > 1
          ? React.createElement(
              'div',
              {
                key: 'daf-counter',
                style: {
                  alignSelf: 'flex-end',
                  fontSize: fsSmall,
                  color: theme.dim,
                  background: theme.soft,
                  border: 'solid 1px ' + theme.edge,
                  borderRadius: 999,
                  padding: '2px 10px',
                },
              },
              rows.length + ' 笔待处理',
            )
          : null,
        rows.map((row) =>
          row.interaction && row.interaction.kind === 'approval'
            ? React.createElement(
            'div',
            { key: String(row.sessionId), style: card },
            ...(settings.detail === 'compact'
              ? [React.createElement('div', {
                  style: {
                    fontSize: fs,
                    color: ink,
                    fontWeight: 500,
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                    whiteSpace: 'nowrap',
                  },
                }, row.label + ' · ' + (row.interaction.toolName || '审批'))]
              : [            React.createElement(
              'div',
              { style: { display: 'flex', alignItems: 'center', gap: 6 } },
              React.createElement('span', {
                style: { width: 6, height: 6, borderRadius: '50%', background: amber, flexShrink: 0 },
              }),
              React.createElement('span', {
                style: { fontSize: fsSmall, color: amber, fontWeight: 600 },
              }, '等待审批'),
              React.createElement('span', {
                title: row.label,
                style: {
                  marginLeft: 'auto',
                  maxWidth: 190,
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                  whiteSpace: 'nowrap',
                  fontSize: fsSmall,
                  color: dim,
                  userSelect: 'text',
                  cursor: 'text',
                },
              }, row.label),
            ),
            React.createElement('div', {
              style: { fontSize: fs, color: ink, fontWeight: 500 },
            }, row.interaction.toolName || '审批'),
            React.createElement('div', {
              style: {
                fontSize: fsSmall,
                color: dim,
                display: '-webkit-box',
                WebkitLineClamp: 3,
                WebkitBoxOrient: 'vertical',
                overflow: 'hidden',
              },
            }, reasonOf(row.interaction)),]),
            React.createElement(
              'div',
              { style: { display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 2 } },
              React.createElement('button', {
                type: 'button',
                onClick: () => {
                  bumpStat('rejected')
                  row.interaction.answer('rejected')
                },
                style: {
                  fontSize: fs,
                  padding: '4px 14px',
                  borderRadius: 8,
                  border: 'solid 1px rgba(43,38,32,0.18)',
                  background: 'transparent',
                  color: ink,
                  cursor: 'pointer',
                },
              }, '拒绝'),
              React.createElement('button', {
                type: 'button',
                onClick: () => {
                  bumpStat('allowed')
                  row.interaction.answer('allowed-once')
                },
                style: {
                  fontSize: fs,
                  padding: '4px 14px',
                  borderRadius: 8,
                  border: 'solid 1px ' + theme.primary,
                  background: theme.primary,
                  color: '#fff',
                  cursor: 'pointer',
                  fontWeight: 500,
                },
              }, '允许一次'),
            ),
          )
            : React.createElement(QuestionPane, {
                fs,
                width: settings.width,
                theme,
                key: 'ask-' + String(row.sessionId),
                interaction: row.interaction,
                label: row.label,
              }),
          ),
        ),
      )
    }
  }

  // —— 可配置参数：不同屏幕尺寸下靠这套默认值兜不住，交给用户自己调 ——
  // localStorage 键：新键优先，缺失时从旧的 dsh-approval-float:* 自动迁移一次（升级用户不丢配置）。
  const SETTINGS_KEY = 'dsh-approval-card:settings'
  const LEGACY_SETTINGS_KEY = 'dsh-approval-float:settings'
  /**
   * 读本地存储：新键优先，缺失时从旧键迁移一次。
   * @param key - 新键
   * @param legacyKey - 旧键
   * @returns 原始字符串或 null
   */
  function readStoredValue(key, legacyKey) {
    try {
      const fresh = window.localStorage.getItem(key)
      if (fresh !== null) return fresh
      const legacy = window.localStorage.getItem(legacyKey)
      if (legacy !== null) {
        window.localStorage.setItem(key, legacy)
        return legacy
      }
    } catch {
      /* 读不到就当没有 */
    }
    return null
  }
  const DEFAULTS = {
    width: 320, // 卡片宽度 px（用户实测值）
    padBottom: 280, // 底部留白 px，滚到底时最后一条停在鲸鱼上方
    maxHeightVh: 75, // 卡片最大高度（视口百分比）
    fadeTop: 50, // 顶部渐隐 px
    fadeBottom: 50, // 底部渐隐 px
    padTop: 50, // 顶部留白 px
    fontSize: 14, // 卡片基础字号 px（其余字号按它推算）
    hue: 'amber', // 色相：amber | blue | green | purple | pink
    detail: 'full', // approval 卡的详细度：full | compact
  }
  const FIELDS = [
    ['width', '卡片宽度', 'px', 240, 560],
    ['padTop', '顶部留白', 'px', 0, 200],
    ['padBottom', '底部留白', 'px', 0, 400],
    ['maxHeightVh', '最大高度', 'vh', 40, 100],
    ['fadeTop', '顶部渐隐', 'px', 0, 80],
    ['fadeBottom', '底部渐隐', 'px', 0, 80],
    ['fontSize', '字体大小', 'px', 10, 18],
  ]
  function readSettings() {
    const out = { ...DEFAULTS }
    try {
      const raw = readStoredValue(SETTINGS_KEY, LEGACY_SETTINGS_KEY)
      if (raw) {
        const parsed = JSON.parse(raw)
        for (const [key] of FIELDS) {
          const value = Number(parsed?.[key])
          if (Number.isFinite(value)) out[key] = value
        }
        if (typeof parsed?.hue === 'string' && ACCENTS[parsed.hue]) out.hue = parsed.hue
        if (parsed?.detail === 'compact' || parsed?.detail === 'full') out.detail = parsed.detail
      }
    } catch {
      /* 读不到就用默认值 */
    }
    return out
  }
  // —— 参数模板：命名保存整套设置 ——
  const TEMPLATE_KEY = 'dsh-approval-card:templates'
  const LEGACY_TEMPLATE_KEY = 'dsh-approval-float:templates'
  function readTemplates() {
    try {
      const raw = readStoredValue(TEMPLATE_KEY, LEGACY_TEMPLATE_KEY)
      if (!raw) return {}
      const parsed = JSON.parse(raw)
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
    } catch {
      return {}
    }
  }
  function writeTemplates(next) {
    try {
      window.localStorage.setItem(TEMPLATE_KEY, JSON.stringify(next))
    } catch {
      /* 存不下就算了 */
    }
  }

  // —— 使用统计：只记"通过本插件完成"的次数 ——
  const STATS_KEY = 'dsh-approval-card:stats'
  const LEGACY_STATS_KEY = 'dsh-approval-float:stats'
  const EMPTY_STATS = { allowed: 0, rejected: 0, answers: 0, lastAt: '' }
  function readStats() {
    const out = { ...EMPTY_STATS }
    try {
      const raw = readStoredValue(STATS_KEY, LEGACY_STATS_KEY)
      if (raw) {
        const parsed = JSON.parse(raw)
        for (const key of ['allowed', 'rejected', 'answers']) {
          const value = Number(parsed?.[key])
          if (Number.isFinite(value) && value >= 0) out[key] = Math.floor(value)
        }
        if (typeof parsed?.lastAt === 'string') out.lastAt = parsed.lastAt
      }
    } catch {
      /* 读不到就当没统计 */
    }
    return out
  }
  function bumpStat(key) {
    try {
      const next = readStats()
      next[key] = (next[key] || 0) + 1
      next.lastAt = new Date().toISOString()
      window.localStorage.setItem(STATS_KEY, JSON.stringify(next))
    } catch {
      /* 存不下就算，不影响作答 */
    }
  }

  function writeSettings(next) {
    try {
      window.localStorage.setItem(SETTINGS_KEY, JSON.stringify(next))
    } catch {
      /* 存不下就只在本次生效 */
    }
  }

  /** 设置页：五个数字输入，改完立即生效（ShellBar 每 800ms 重读一次）。 */
  function createSettingsSection() {
    return function ApprovalFloatSettings() {
      const React = ReactRef
      const textOf = (value) => {
        const out = {}
        for (const [key] of FIELDS) out[key] = String(value[key])
        out.hue = value.hue || 'amber'
        out.detail = value.detail || 'full'
        return out
      }
      const [draft, setDraft] = React.useState(() => textOf(readSettings()))
      const [status, setStatus] = React.useState('saved')
      const stats = readStats()
      const [templates, setTemplates] = React.useState(() => readTemplates())
      const [name, setName] = React.useState('')
      const [dump, setDump] = React.useState('')
      // 输入过程中只改草稿：一旦在这里做 clamp，敲第一位就会被拉回边界值，根本没法输入。
      const change = (key) => (event) => {
        const text = event.target.value
        setDraft((prev) => ({ ...prev, [key]: text }))
        setStatus('dirty')
      }
      const commit = (key, min, max) => () => {
        const raw = Number(draft[key])
        const value = Number.isFinite(raw) && draft[key] !== '' ? Math.min(max, Math.max(min, raw)) : DEFAULTS[key]
        const next = { ...readSettings(), [key]: value }
        writeSettings(next)
        setDraft((prev) => ({ ...prev, [key]: String(value) }))
        setStatus('saved')
      }
      const applySettings = (partial) => {
        const next = { ...readSettings(), ...partial }
        writeSettings(next)
        setDraft(textOf(next))
        setStatus('saved')
      }
      const saveTemplate = () => {
        const trimmed = name.trim()
        if (trimmed === '') return
        const next = { ...templates, [trimmed]: readSettings() }
        writeTemplates(next)
        setTemplates(next)
        setName('')
      }
      const applyTemplate = (templateName) => {
        const template = templates[templateName]
        if (!template || typeof template !== 'object') return
        const merged = { ...DEFAULTS, ...template }
        writeSettings(merged)
        setDraft(textOf(merged))
        setStatus('saved')
      }
      const removeTemplate = (templateName) => {
        const next = { ...templates }
        delete next[templateName]
        writeTemplates(next)
        setTemplates(next)
      }
      const reset = () => {
        writeSettings({ ...DEFAULTS })
        setDraft(textOf(DEFAULTS))
        setStatus('saved')
      }
      const slide = (key, min, max) => (event) => {
        const value = Math.min(max, Math.max(min, Number(event.target.value)))
        const next = { ...readSettings(), [key]: value }
        writeSettings(next)
        setDraft((prev) => ({ ...prev, [key]: String(value) }))
        setStatus('saved')
      }
      const row = (key, label, unit, min, max) =>
        React.createElement(
          'div',
          { key, style: { display: 'flex', flexDirection: 'column', gap: 2, padding: '4px 0', fontSize: 13 } },
          React.createElement(
            'div',
            { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12 } },
            React.createElement('span', null, label),
            React.createElement(
              'span',
              { style: { display: 'flex', alignItems: 'center', gap: 6 } },
              React.createElement('input', {
                type: 'number',
                min,
                max,
                value: draft[key],
                onChange: change(key),
                onBlur: commit(key, min, max),
                onKeyDown: (event) => {
                  if (event.key === 'Enter') event.currentTarget.blur()
                },
                style: {
                  width: 84,
                  padding: '4px 8px',
                  borderRadius: 6,
                  border: '1px solid rgba(128,128,128,0.4)',
                  background: 'transparent',
                  color: 'inherit',
                  fontSize: 13,
                },
              }),
              React.createElement('span', { style: { opacity: 0.6 } }, unit),
            ),
          ),
          React.createElement('input', {
            type: 'range',
            min,
            max,
            step: 1,
            value: Number(draft[key]) || min,
            onChange: slide(key, min, max),
            style: {
              width: '100%',
              // 滑块固定白+蓝，不跟随主题：琥珀主题下黄色滑块太扎眼
              accentColor: '#2c6fb8',
              cursor: 'pointer',
            },
          }),
        )
      return React.createElement(
        'div',
        { style: { display: 'flex', flexDirection: 'column', gap: 8 } },
        React.createElement(
          'div',
          { style: { fontSize: 13, opacity: 0.75, lineHeight: 1.6 } },
          '审批/提问卡片的外观参数。输入完点别处或按回车即自动保存，立即生效，刷新后仍保留。',
        ),
        ...FIELDS.map(([key, label, unit, min, max]) => row(key, label, unit, min, max)),
        React.createElement(
          'div',
          { style: { display: 'flex', alignItems: 'center', gap: 10, padding: '6px 0', fontSize: 13 } },
          React.createElement('span', null, '审批卡'),
          ...['full', 'compact'].map((mode) =>
            React.createElement(
              'button',
              {
                key: mode,
                type: 'button',
                onClick: () => applySettings({ detail: mode }),
                style: {
                  padding: '3px 12px',
                  borderRadius: 8,
                  border:
                    (draft.detail || 'full') === mode
                      ? 'solid 1px ' + (ACCENTS[draft.hue || 'amber'] || ACCENTS.amber).accent
                      : '1px solid rgba(128,128,128,0.4)',
                  background:
                    (draft.detail || 'full') === mode
                      ? (ACCENTS[draft.hue || 'amber'] || ACCENTS.amber).tint
                      : 'transparent',
                  color: 'inherit',
                  fontSize: 13,
                  cursor: 'pointer',
                },
              },
              mode === 'full' ? '详细' : '简略',
            ),
          ),
          React.createElement('span', { style: { opacity: 0.55, fontSize: 12 } }, '简略只留一行'),
        ),
        React.createElement(
          'div',
          { style: { display: 'flex', alignItems: 'center', gap: 10, padding: '6px 0', fontSize: 13 } },
          React.createElement('span', null, '配色'),
          ...HUE_ORDER.map((hueKey) =>
            React.createElement('button', {
              key: hueKey,
              type: 'button',
              title: ACCENTS[hueKey].name,
              onClick: () => applySettings({ hue: hueKey }),
              style: {
                width: 22,
                height: 22,
                borderRadius: 11,
                border: draft.hue === hueKey ? 'solid 2px ' + ACCENTS[hueKey].accent : 'solid 1px rgba(128,128,128,0.35)',
                background: ACCENTS[hueKey].swatch,
                // 选中态：一圈细实环 + 一圈极淡外扩，不做大范围散射（糊成一团不好看）
                boxShadow:
                  draft.hue === hueKey
                    ? '0 0 0 2px ' +
                      rgbaOf(ACCENTS[hueKey].accent, 0.85) +
                      ', 0 0 0 5px ' +
                      rgbaOf(ACCENTS[hueKey].accent, 0.12)
                    : 'none',
                transition: 'box-shadow 160ms ease, border-color 160ms ease',
                cursor: 'pointer',
                padding: 0,
              },
            }),
          ),
          React.createElement('span', { style: { opacity: 0.6, fontSize: 12 } }, (ACCENTS[draft.hue] || ACCENTS.amber).name),
        ),
        React.createElement(
          'div',
          {
            style: {
              marginTop: 8,
              paddingTop: 10,
              borderTop: '1px solid rgba(128,128,128,0.2)',
              display: 'flex',
              flexDirection: 'column',
              gap: 6,
            },
          },
          React.createElement('div', { style: { fontSize: 13, opacity: 0.75 } }, '参数模板'),
          React.createElement(
            'div',
            { style: { display: 'flex', gap: 6, alignItems: 'center' } },
            React.createElement('input', {
              value: name,
              placeholder: '给当前参数起个名字',
              onChange: (event) => setName(event.target.value),
              onKeyDown: (event) => {
                if (event.key === 'Enter') saveTemplate()
              },
              style: {
                flex: 1,
                padding: '4px 8px',
                borderRadius: 6,
                border: '1px solid rgba(128,128,128,0.4)',
                background: 'transparent',
                color: 'inherit',
                fontSize: 13,
              },
            }),
            React.createElement(
              'button',
              {
                type: 'button',
                onClick: saveTemplate,
                style: {
                  padding: '4px 12px',
                  borderRadius: 8,
                  border: '1px solid rgba(128,128,128,0.4)',
                  background: 'transparent',
                  color: 'inherit',
                  fontSize: 13,
                  cursor: 'pointer',
                },
              },
              '存为模板',
            ),
          ),
          ...Object.keys(templates).map((templateName) =>
            React.createElement(
              'div',
              { key: templateName, style: { display: 'flex', alignItems: 'center', gap: 8, fontSize: 12 } },
              React.createElement('span', { style: { flex: 1, opacity: 0.8 } }, templateName),
              React.createElement(
                'button',
                {
                  type: 'button',
                  onClick: () => applyTemplate(templateName),
                  style: {
                    padding: '2px 10px',
                    borderRadius: 6,
                    border: '1px solid rgba(128,128,128,0.4)',
                    background: 'transparent',
                    color: 'inherit',
                    fontSize: 12,
                    cursor: 'pointer',
                  },
                },
                '应用',
              ),
              React.createElement(
                'button',
                {
                  type: 'button',
                  onClick: () => removeTemplate(templateName),
                  style: {
                    padding: '2px 8px',
                    borderRadius: 6,
                    border: 'none',
                    background: 'transparent',
                    color: 'inherit',
                    fontSize: 12,
                    opacity: 0.5,
                    cursor: 'pointer',
                  },
                },
                '删除',
              ),
            ),
          ),
          Object.keys(templates).length === 0
            ? React.createElement('div', { style: { fontSize: 12, opacity: 0.45 } }, '还没有模板')
            : null,
        ),
        React.createElement(
          'div',
          {
            style: {
              marginTop: 6,
              paddingTop: 10,
              borderTop: '1px solid rgba(128,128,128,0.2)',
              fontSize: 13,
              lineHeight: 1.7,
            },
          },
          React.createElement('div', { style: { opacity: 0.75 } }, '本插件已处理'),
          React.createElement(
            'div',
            null,
            `允许 ${stats.allowed} 次 · 拒绝 ${stats.rejected} 次 · 回答 ${stats.answers} 次`,
          ),
          React.createElement(
            'div',
            { style: { fontSize: 12, opacity: 0.55 } },
            stats.lastAt ? `最近一次：${new Date(stats.lastAt).toLocaleString()}` : '还没有通过本插件处理过事项',
          ),
        ),
        React.createElement(
          'button',
          {
            type: 'button',
            onClick: reset,
            style: {
              alignSelf: 'flex-start',
              marginTop: 4,
              padding: '5px 14px',
              borderRadius: 8,
              border: '1px solid rgba(128,128,128,0.4)',
              background: 'transparent',
              color: 'inherit',
              fontSize: 13,
              cursor: 'pointer',
            },
          },
          '恢复默认值',
        ),
        React.createElement(
          'button',
          {
            type: 'button',
            onClick: () => setDump(JSON.stringify(readSettings())),
            style: {
              alignSelf: 'flex-start',
              padding: '5px 14px',
              borderRadius: 8,
              border: '1px solid rgba(128,128,128,0.4)',
              background: 'transparent',
              color: 'inherit',
              fontSize: 13,
              cursor: 'pointer',
            },
          },
          '查看当前参数',
        ),
        dump
          ? React.createElement(
              'code',
              {
                style: {
                  display: 'block',
                  fontSize: 11,
                  padding: '6px 8px',
                  borderRadius: 6,
                  background: 'rgba(128,128,128,0.12)',
                  wordBreak: 'break-all',
                  userSelect: 'all',
                },
              },
              dump,
            )
          : null,
        React.createElement(
          'div',
          {
            style: {
              fontSize: 12,
              marginTop: 2,
              color: status === 'saved' ? '#3f8f4f' : '#b8822c',
            },
          },
          status === 'saved' ? '✓ 已保存' : '有未保存的修改，点别处或按回车保存',
        ),
      )
    }
  }

  /** 把审批卡注册进 shell.overlay（覆盖整帧的浮层槽位，位置自己定）。 */
  function registerShellBar(ctx) {
    try {
      const React = ReactRef
      if (!React || typeof React.createElement !== 'function') {
        report('bar no-react', true)
        return
      }
      const slots = ctx.slots
      if (!slots || typeof slots.register !== 'function') {
        report('bar no-slots', true)
        return
      }
      const uiSession = ctx.uiSession ?? ctx.get?.('uiSession')
      const sessions = ctx.sessions ?? ctx.get?.('sessions')
      if (!uiSession || !sessions) {
        report('bar no-services', true)
        return
      }
      slots.inject('shell.overlay', () =>
        slots.register(
          { name: 'shell.overlay', id: 'daf-approval-bar' },
          createShellBar(uiSession, sessions),
        ),
      )
      report('bar registered', true)
      try {
        const Section = createSettingsSection()
        slots.inject('settings.section', () =>
          slots.register(
            { name: 'settings.section', id: 'daf-settings', order: 60, label: () => '审批浮层' },
            Section,
          ),
        )
        report('settings registered', true)
      } catch (error) {
        report(`settings-error ${(error && error.message) || String(error)}`, true)
      }
    } catch (error) {
      report(`bar-error ${(error && error.message) || String(error)}`, true)
    }
  }
  function apply(ctx) {
    // 同一页面可能被重复加载（刷新、换路由、插件重挂）：
    // 旧实例的定时器若不清掉，它会拿过期几何反复覆盖样式，表现为"位置定死不动"。
    try {
      window.__approvalFloatTeardown?.()
    } catch {
      /* 旧实例清理失败无所谓，继续挂新的 */
    }
    try {
      report(`mounted mode-ready build=${BUILD_TAG} client=${CLIENT_TAG}`, true)
      registerShellBar(ctx)
    } catch (error) {
      console.warn('[dsh-approval-card] 挂载失败，浮层未启用（审批不受影响）', error)
      report(`apply-error ${(error && error.stack) || String(error)}`, true)
    }
  }

  window.__ModuleLoader__.load({
    id: 'dsh-approval-card',
    factory: (require) => {
      const module = { exports: {} }
      try {
        ReactRef = require('react')
      } catch {
        ReactRef = null
      }
      const exports = module.exports
      exports.apply = apply
      exports.inject = inject
      return module.exports
    },
  })
})()
