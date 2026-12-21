/* ==========================================================================
   MioAgent — Official Editorial Frontend (Clean-Slate Main Orchestrator)
   Unified Warm Paper (Day) × Softened Nocturne Study (Night)
   100% real backend wiring: REST + Control WS + MirrorSocket + Markdown.
   Zero legacy CSS, zero innerHTML, zero colorful emojis.
   ========================================================================== */

import { createIdentity } from './state/identity.js';
import { createApiClient, describeApiError } from './net/api-client.js';
import { MirrorSocket } from './net/ws-client.js';
import { renderMarkdown } from './utils/markdown.js';
import { icon } from './editorial-icons.js';
import {
  h,
  renderWorkspacePage,
  renderInspectorContent,
  openSettingsModal,
  openAuthGateModal,
  openCommandPalette,
} from './editorial-pages.js';

const THEME_KEY = 'mio.editorial.theme.v1';
const LANG_KEY = 'mio.editorial.lang.v1';
const SIDEBAR_KEY = 'mio.editorial.sidebar.v1';
const THREADS_KEY = 'mio.editorial.threads.v1';

/* ==========================================================================
   i18n Dictionaries (zh-TW default, zh-CN, en)
   ========================================================================== */
const I18N = {
  'zh-TW': {
    editionDay: '紙感日間',
    editionNight: '柔暮夜間',
    newChat: '新建對話',
    navChat: '對話',
    navSearch: '搜尋',
    navConnectors: '連接器',
    navSkills: '技能',
    navScheduled: '排程任務',
    navLibrary: '資料庫',
    navGoals: '目標',
    navInbox: '收件匣',
    navUsage: '用量統計',
    navIdentity: '身份設定',
    navMemory: '長期記憶',
    workspaceGroup: '工作台管理',
    recentThreads: '最近對話',
    settings: '設定',
    settingsTitle: '偏好設定與帳號',
    themeDay: '紙感',
    themeNight: '暮色',
    toggleThemeCmd: '切換日間 / 夜間模式',
    commandPalette: '命令面板',
    palettePlaceholder: '輸入指令或頁面名稱...',
    inspectorTitle: '即時面板',
    toggleInspector: '開啟 / 關閉即時面板',
    tabLive: '動態',
    tabApprovals: '審批',
    tabDocs: '文件',
    tabTrace: '追蹤',
    engineOnline: '引擎線上',
    engineOffline: '引擎離線',
    engineBusy: '任務執行中',
    heroKickerDay: 'MioAgent · 溫潤紙感',
    heroKickerNight: 'MioAgent · 柔暮書齋',
    heroTitleDay: '你好，我是 MioAgent。今天想完成什麼？',
    heroTitleNight: '夜色正好，一起把想法落到實處。',
    heroSubtitle: '直接描述你的任務：我可以進行對話分析、自動開啟真實瀏覽器查資料與辦事，並在關鍵操作前向你確認。',
    trustNote: '真實瀏覽器驅動：所有價格、餘票與網頁狀態均來自即時查閱，絕不編造。',
    card1Title: '澳門《復仇者聯盟5》電影票',
    card1Desc: '點擊填入輸入框，可自由修改',
    card1Prompt: '幫我查詢澳門今天或本週《復仇者聯盟5》電影票場次與票價',
    card2Title: '香港親子餐廳推薦',
    card2Desc: '點擊填入輸入框，可自由修改',
    card2Prompt: '幫我找香港評分高、適合家庭的親子餐廳，列出地點、特色與人均消費',
    card3Title: '紐約萬豪聖誕房態',
    card3Desc: '點擊填入輸入框，可自由修改',
    card3Prompt: '幫我查紐約市區萬豪酒店今年聖誕節前後的房態與大致價格區間',
    composerPlaceholder: '給 MioAgent 發送訊息…（Enter 發送，Shift+Enter 換行）',
    planMode: '規劃模式',
    uploadFile: '附件',
    compactBtn: '壓縮上下文',
    send: '發送',
    stop: '停止',
    thinkingLabel: '思考與執行步驟',
    copy: '複製',
    copied: '已複製',
    helpful: '有幫助',
    notHelpful: '需改進',
    feedbackSent: '已記錄回饋',
    untitledChat: '新對話',
    loading: '載入中…',
    refresh: '重新整理',
    add: '新增',
    save: '儲存',
    saved: '已儲存',
    deleted: '已刪除',
    close: '關閉',
    open: '開啟',
    inspect: '檢視',
    download: '下載',
    approve: '批准',
    deny: '拒絕',
    enabled: '已啟用',
    disabled: '已停用',
    paused: '已暫停',
    pause: '暫停',
    resume: '恢復',
    done: '已完成',
    active: '進行中',
    yes: '是',
    no: '否',
    idle: '閒置中',
    running: '執行中',
    enterName: '請輸入名稱',
    enterRequired: '請填寫必要欄位',
    searchDesc: '同時檢索本機對話與跨會話知識庫索引。',
    searchPlaceholder: '輸入關鍵字搜尋對話或知識庫…',
    searchEmptyTitle: '開始搜尋',
    searchEmptyDesc: '輸入關鍵字以檢索歷史訊息與個人知識庫。',
    localMatches: '本機對話命中',
    knowledgeMatches: '知識庫索引命中',
    noKnowledgeHits: '知識庫暫無符合項目',
    connectorsDesc: '管理已連接的 MCP 工具與外部服務。',
    connectorName: '連接器名稱',
    noConnectors: '尚未設定自訂連接器',
    noConnectorsDesc: '在上方輸入名稱與位址以新增連接器。',
    skillsDesc: '檢視並管理可重複使用的任務技能。',
    skillName: '技能名稱',
    skillDescPlaceholder: '技能說明或提示詞…',
    noSkills: '暫無技能',
    noSkillsDesc: '新增自訂技能後可一鍵套用到對話中。',
    useInChat: '在對話中使用',
    scheduledDesc: '設定定時自動執行的背景任務。',
    scheduleTitle: '任務名稱',
    schedulePrompt: '執行指令內容…',
    noScheduled: '暫無排程任務',
    noScheduledDesc: '建立一個排程任務讓 MioAgent 定時回報。',
    libraryDesc: '管理個人知識片段與任務產出檔案。',
    libraryItemTitle: '標題',
    libraryItemContent: '內容或連結…',
    noLibrary: '資料庫目前為空',
    noLibraryDesc: '儲存常用筆記、連結或參考資料。',
    artifactsSection: '任務產出檔案',
    goalsDesc: '追蹤長期目標與里程碑進度。',
    goalPlaceholder: '新增一個目標…',
    noGoals: '尚未建立目標',
    noGoalsDesc: '新增目標以幫助助手對齊你的優先事項。',
    inboxDesc: '檢視排程回報、系統通知與待辦提醒。',
    notification: '通知',
    read: '已讀',
    markRead: '標為已讀',
    markAllRead: '全部標為已讀',
    allMarkedRead: '已全部標為已讀',
    noInbox: '收件匣目前為空',
    noInboxDesc: '新的任務結果或系統通知會顯示在這裡。',
    usageDesc: '檢視引擎健康狀態、任務數與 Token 用量。',
    engineMode: '引擎模式',
    totalTasks: '任務總數',
    totalTokens: 'Token 總量',
    browserReady: '瀏覽器就緒',
    dailyBreakdown: '每日用量明細',
    tasksUnit: '次任務',
    identityDesc: '自訂助手稱呼與 SOUL 系統人格設定。',
    assistantName: '助手名稱',
    soulLabel: 'SOUL / 系統指示',
    soulPlaceholder: '描述你希望 MioAgent 遵循的語氣、規則與偏好…',
    resetDefault: '恢復預設',
    resetDone: '已恢復預設身份設定',
    memoryDesc: '管理 MioAgent 跨對話記住的個人偏好與事實。',
    memoryPlaceholder: '新增一條長期記憶…',
    memorySummary: '個人摘要',
    memorySummaryPlaceholder: '背景簡介與長期偏好摘要…',
    noMemory: '暫無記憶項目',
    noMemoryDesc: '新增常用偏好，讓後續對話更懂你。',
    liveStatus: '執行引擎狀態',
    openBrowser: '開啟即時瀏覽器',
    focusBrowser: '瀏覽器已開啟',
    recentSteps: '近期步驟',
    activityLog: '活動日誌',
    noActivity: '暫無活動紀錄',
    sandboxRequestTitle: '助手申請開啟真實瀏覽器',
    actionApproval: '關鍵操作待確認',
    autoApproveMode: '自動批准瀏覽器沙盒',
    noPendingApprovals: '目前沒有待審批項目',
    noDocs: '尚無工作文件',
    noDocsDesc: '助手產出的協作文件會顯示在這裡。',
    noTraces: '暫無任務追蹤紀錄',
    traceTitle: '任務追蹤',
    appearance: '外觀與語言',
    language: '介面語言',
    accountSection: '帳號隔離與登入',
    passwordPlaceholder: '帳號密碼（選填）',
    switchUser: '切換使用者',
    login: '登入',
    register: '註冊帳號',
    switchedUser: '已切換使用者',
    enterPassword: '請輸入密碼',
    loginSuccess: '登入成功',
    registerSuccess: '註冊並登入成功',
    dataManagement: '資料管理',
    exportData: '匯出個人資料 JSON',
    exported: '已匯出 JSON',
    clearChats: '清除本機對話',
    clearedChats: '已清除本機對話',
    planDraftTitle: '執行計畫草案',
    approvePlan: '批准並執行',
    rejectPlan: '取消計畫',
    questionTitle: '助手需要你的補充資訊',
    submitAnswer: '送出回覆',
    browserLive: '即時瀏覽器畫面',
    takeControl: '人工接管',
    handBack: '交還助手',
    closeBrowser: '關閉瀏覽器',
    go: '前往',
    waitingFrames: '等待瀏覽器畫面串流…',
    compacted: '已完成上下文壓縮',
    uploaded: '已上傳附件',
    cancelled: '已中止目前任務',
    authWelcome: '歡迎使用 MioAgent',
    authSubtitle: '多租戶隔離空間：登入帳號可跨裝置保存記憶、目標與專屬 MCP；或直接點選下方「免帳號使用」立即體驗。',
    authTabLogin: '登入帳號',
    authTabRegister: '註冊新帳號',
    authUserPlaceholder: '輸入帳號名稱（例如 alice）',
    authPassLoginPlaceholder: '輸入密碼',
    authPassRegisterPlaceholder: '設定密碼（至少 6 碼）',
    authRequiredErr: '請輸入帳號與密碼',
    authFailedErr: '驗證失敗',
    authBtnLogin: '登入',
    authBtnRegister: '建立帳號並登入',
    authDivider: '或直接體驗',
    authGuestTitle: '免帳號使用（立即開始）',
    authGuestSub: '以目前 IP 作為隔離憑證・目前不限量免費測試（DeepSeek 等效額度 100%）',
    authGuestFail: '無法啟動免帳號模式',
    authGuestToast: '已進入免帳號使用模式（依目前 IP 隔離）',
    quotaTitle: '額度用量（DeepSeek 等效換算）',
    quotaUnlimited: '不限量測試中',
    quotaRemaining: '剩餘',
    quotaUsedLabel: '已用等效 DeepSeek Token',
    quotaRawLabel: '原始',
    quotaTasksUnit: '次任務',
    quotaDesc: '額度以 DeepSeek 1.0× 為基準，各模型支援獨立換算倍率；目前測試期維持 100% 不限量。',
    accountLoggedIn: '已登入帳號',
    accountLoggedInDesc: '目前為正式帳號工作階段，所有記憶、目標與專屬 MCP 已獨立隔離。',
    accountGuestTitle: '免帳號使用（IP 憑證）',
    accountGuestDesc: '目前以 IP 憑證隔離；可隨時登入或註冊以跨裝置保存資料。',
    logoutBtn: '退出登入',
    logoutToast: '已退出登入',
    loginOrRegister: '登入 / 註冊',
    switchIdentity: '切換身分',
  },
  'zh-CN': {
    editionDay: '纸感日间',
    editionNight: '柔暮夜间',
    newChat: '新建对话',
    navChat: '对话',
    navSearch: '搜索',
    navConnectors: '连接器',
    navSkills: '技能',
    navScheduled: '定时任务',
    navLibrary: '资料库',
    navGoals: '目标',
    navInbox: '收件箱',
    navUsage: '用量统计',
    navIdentity: '身份设定',
    navMemory: '长期记忆',
    workspaceGroup: '工作台管理',
    recentThreads: '最近对话',
    settings: '设置',
    settingsTitle: '偏好设置与账号',
    themeDay: '纸感',
    themeNight: '暮色',
    toggleThemeCmd: '切换日间 / 夜间模式',
    commandPalette: '命令面板',
    palettePlaceholder: '输入指令或页面名称...',
    inspectorTitle: '实时面板',
    toggleInspector: '打开 / 关闭实时面板',
    tabLive: '动态',
    tabApprovals: '审批',
    tabDocs: '文档',
    tabTrace: '追踪',
    engineOnline: '引擎在线',
    engineOffline: '引擎离线',
    engineBusy: '任务执行中',
    heroKickerDay: 'MioAgent · 温润纸感',
    heroKickerNight: 'MioAgent · 柔暮书斋',
    heroTitleDay: '你好，我是 MioAgent。今天想完成什么？',
    heroTitleNight: '夜色正好，一起把想法落到实处。',
    heroSubtitle: '直接描述你的任务：我可以进行对话分析、自动打开真实浏览器查数据与办事，并在关键操作前向你确认。',
    trustNote: '真实浏览器驱动：所有价格、余票与网页状态均来自实时抓取，从不编造。',
    card1Title: '澳门《复仇者联盟5》电影票',
    card1Desc: '点击填入输入框，可自由修改',
    card1Prompt: '帮我查询澳门今天或本周《复仇者联盟5》电影票场次与票价',
    card2Title: '香港亲子餐厅推荐',
    card2Desc: '点击填入输入框，可自由修改',
    card2Prompt: '帮我找香港评分高、适合家庭的亲子餐厅，列出地点、特色与人均消费',
    card3Title: '纽约万豪圣诞房态',
    card3Desc: '点击填入输入框，可自由修改',
    card3Prompt: '帮我查纽约市区万豪酒店今年圣诞节前后的房态与大致价格区间',
    composerPlaceholder: '给 MioAgent 发消息…（Enter 发送，Shift+Enter 换行）',
    planMode: '规划模式',
    uploadFile: '附件',
    compactBtn: '压缩上下文',
    send: '发送',
    stop: '停止',
    thinkingLabel: '思考与执行步骤',
    copy: '复制',
    copied: '已复制',
    helpful: '有帮助',
    notHelpful: '需改进',
    feedbackSent: '已记录反馈',
    untitledChat: '新对话',
    loading: '加载中…',
    refresh: '刷新',
    add: '添加',
    save: '保存',
    saved: '已保存',
    deleted: '已删除',
    close: '关闭',
    open: '打开',
    inspect: '查看',
    download: '下载',
    approve: '批准',
    deny: '拒绝',
    enabled: '已启用',
    disabled: '已停用',
    paused: '已暂停',
    pause: '暂停',
    resume: '恢复',
    done: '已完成',
    active: '进行中',
    yes: '是',
    no: '否',
    idle: '空闲中',
    running: '运行中',
    enterName: '请输入名称',
    enterRequired: '请填写必填项',
    searchDesc: '同时检索本地对话与跨会话知识库索引。',
    searchPlaceholder: '输入关键词搜索对话或知识库…',
    searchEmptyTitle: '开始搜索',
    searchEmptyDesc: '输入关键词以检索历史消息与个人知识库。',
    localMatches: '本地对话命中',
    knowledgeMatches: '知识库索引命中',
    noKnowledgeHits: '知识库暂无匹配项',
    connectorsDesc: '管理已连接的 MCP 工具与外部服务。',
    connectorName: '连接器名称',
    noConnectors: '尚未配置自定义连接器',
    noConnectorsDesc: '在上方输入名称与地址以添加连接器。',
    skillsDesc: '查看并管理可复用的任务技能。',
    skillName: '技能名称',
    skillDescPlaceholder: '技能说明或提示词…',
    noSkills: '暂无技能',
    noSkillsDesc: '添加自定义技能后可一键应用到对话中。',
    useInChat: '在对话中使用',
    scheduledDesc: '设置定时自动执行的后台任务。',
    scheduleTitle: '任务名称',
    schedulePrompt: '执行指令内容…',
    noScheduled: '暂无定时任务',
    noScheduledDesc: '创建一个定时任务让 MioAgent 定时回报。',
    libraryDesc: '管理个人知识片段与任务产出文件。',
    libraryItemTitle: '标题',
    libraryItemContent: '内容或链接…',
    noLibrary: '资料库目前为空',
    noLibraryDesc: '保存常用笔记、链接或参考资料。',
    artifactsSection: '任务产出文件',
    goalsDesc: '追踪长期目标与里程碑进度。',
    goalPlaceholder: '添加一个目标…',
    noGoals: '尚未创建目标',
    noGoalsDesc: '添加目标以帮助助手对齐你的优先事项。',
    inboxDesc: '查看定时回报、系统通知与待办提醒。',
    notification: '通知',
    read: '已读',
    markRead: '标为已读',
    markAllRead: '全部标为已读',
    allMarkedRead: '已全部标为已读',
    noInbox: '收件箱目前为空',
    noInboxDesc: '新的任务结果或系统通知会显示在这里。',
    usageDesc: '查看引擎健康状态、任务数与 Token 用量。',
    engineMode: '引擎模式',
    totalTasks: '任务总数',
    totalTokens: 'Token 总量',
    browserReady: '浏览器就绪',
    dailyBreakdown: '每日用量明细',
    tasksUnit: '次任务',
    identityDesc: '自定义助手称呼与 SOUL 系统人格设置。',
    assistantName: '助手名称',
    soulLabel: 'SOUL / 系统指令',
    soulPlaceholder: '描述你希望 MioAgent 遵循的语气、规则与偏好…',
    resetDefault: '恢复默认',
    resetDone: '已恢复默认身份设置',
    memoryDesc: '管理 MioAgent 跨对话记住的个人偏好与事实。',
    memoryPlaceholder: '添加一条长期记忆…',
    memorySummary: '个人摘要',
    memorySummaryPlaceholder: '背景简介与长期偏好摘要…',
    noMemory: '暂无记忆条目',
    noMemoryDesc: '添加常用偏好，让后续对话更懂你。',
    liveStatus: '执行引擎状态',
    openBrowser: '打开实时浏览器',
    focusBrowser: '浏览器已打开',
    recentSteps: '近期步骤',
    activityLog: '活动日志',
    noActivity: '暂无活动记录',
    sandboxRequestTitle: '助手申请打开真实浏览器',
    actionApproval: '关键操作待确认',
    autoApproveMode: '自动批准浏览器沙盒',
    noPendingApprovals: '目前没有待审批项目',
    noDocs: '暂无工作文档',
    noDocsDesc: '助手产出的协作文档会显示在这里。',
    noTraces: '暂无任务追踪记录',
    traceTitle: '任务追踪',
    appearance: '外观与语言',
    language: '界面语言',
    accountSection: '账号隔离与登录',
    passwordPlaceholder: '账号密码（选填）',
    switchUser: '切换用户',
    login: '登录',
    register: '注册账号',
    switchedUser: '已切换用户',
    enterPassword: '请输入密码',
    loginSuccess: '登录成功',
    registerSuccess: '注册并登录成功',
    dataManagement: '数据管理',
    exportData: '导出个人数据 JSON',
    exported: '已导出 JSON',
    clearChats: '清除本地对话',
    clearedChats: '已清除本地对话',
    planDraftTitle: '执行计划草案',
    approvePlan: '批准并执行',
    rejectPlan: '取消计划',
    questionTitle: '助手需要你的补充信息',
    submitAnswer: '提交回复',
    browserLive: '实时浏览器画面',
    takeControl: '人工接管',
    handBack: '交还助手',
    closeBrowser: '关闭浏览器',
    go: '前往',
    waitingFrames: '等待浏览器画面流…',
    compacted: '已完成上下文压缩',
    uploaded: '已上传附件',
    cancelled: '已中止当前任务',
    authWelcome: '欢迎使用 MioAgent',
    authSubtitle: '多租户隔离空间：登录账号可跨设备保存记忆、目标与专属 MCP；或直接点击下方“免账号使用”立即体验。',
    authTabLogin: '登录账号',
    authTabRegister: '注册新账号',
    authUserPlaceholder: '输入账号名称（例如 alice）',
    authPassLoginPlaceholder: '输入密码',
    authPassRegisterPlaceholder: '设置密码（至少 6 位）',
    authRequiredErr: '请输入账号和密码',
    authFailedErr: '验证失败',
    authBtnLogin: '登录',
    authBtnRegister: '创建账号并登录',
    authDivider: '或直接体验',
    authGuestTitle: '免账号使用（立即开始）',
    authGuestSub: '以当前 IP 作为隔离凭证・当前不限量免费测试（DeepSeek 等效额度 100%）',
    authGuestFail: '无法启动免账号模式',
    authGuestToast: '已进入免账号使用模式（按当前 IP 隔离）',
    quotaTitle: '额度用量（DeepSeek 等效换算）',
    quotaUnlimited: '不限量测试中',
    quotaRemaining: '剩余',
    quotaUsedLabel: '已用等效 DeepSeek Token',
    quotaRawLabel: '原始',
    quotaTasksUnit: '次任务',
    quotaDesc: '额度以 DeepSeek 1.0× 为基准，各模型支持独立换算倍率；当前测试期保持 100% 不限量。',
    accountLoggedIn: '已登录账号',
    accountLoggedInDesc: '当前为正式账号会话，所有记忆、目标与专属 MCP 已独立隔离。',
    accountGuestTitle: '免账号使用（IP 凭证）',
    accountGuestDesc: '当前以 IP 凭证隔离；可随时登录或注册以跨设备保存数据。',
    logoutBtn: '退出登录',
    logoutToast: '已退出登录',
    loginOrRegister: '登录 / 注册',
    switchIdentity: '切换身份',
  },
  en: {
    editionDay: 'Warm Paper',
    editionNight: 'Nocturne',
    newChat: 'New chat',
    navChat: 'Chat',
    navSearch: 'Search',
    navConnectors: 'Connectors',
    navSkills: 'Skills',
    navScheduled: 'Scheduled',
    navLibrary: 'Library',
    navGoals: 'Goals',
    navInbox: 'Inbox',
    navUsage: 'Usage',
    navIdentity: 'Identity',
    navMemory: 'Memory',
    workspaceGroup: 'Workspace',
    recentThreads: 'Recent',
    settings: 'Settings',
    settingsTitle: 'Preferences & Account',
    themeDay: 'Paper',
    themeNight: 'Nocturne',
    toggleThemeCmd: 'Toggle Day / Night theme',
    commandPalette: 'Command Palette',
    palettePlaceholder: 'Type a command or page…',
    inspectorTitle: 'Live Panel',
    toggleInspector: 'Toggle Live Panel',
    tabLive: 'Live',
    tabApprovals: 'Approvals',
    tabDocs: 'Docs',
    tabTrace: 'Trace',
    engineOnline: 'Engine online',
    engineOffline: 'Engine offline',
    engineBusy: 'Running task',
    heroKickerDay: 'MioAgent · Warm Paper',
    heroKickerNight: 'MioAgent · Nocturne Study',
    heroTitleDay: 'Hello, I am MioAgent. What shall we work on?',
    heroTitleNight: 'Quiet hours. Let us turn ideas into action.',
    heroSubtitle: 'Describe any task: I can analyze, open a real browser to verify live data, and ask before sensitive actions.',
    trustNote: 'Real browser powered: prices, availability, and web status are always verified live.',
    card1Title: 'Macau Avengers 5 Tickets',
    card1Desc: 'Click to fill composer',
    card1Prompt: 'Check Macau showtimes and ticket prices for Avengers 5 this week',
    card2Title: 'Hong Kong Family Restaurants',
    card2Desc: 'Click to fill composer',
    card2Prompt: 'Find top-rated family-friendly restaurants in Hong Kong with locations and price ranges',
    card3Title: 'NYC Marriott Holiday Rates',
    card3Desc: 'Click to fill composer',
    card3Prompt: 'Check Marriott hotel availability and approximate rates in NYC around Christmas',
    composerPlaceholder: 'Message MioAgent… (Enter to send, Shift+Enter for newline)',
    planMode: 'Plan Mode',
    uploadFile: 'Attach',
    compactBtn: 'Compact',
    send: 'Send',
    stop: 'Stop',
    thinkingLabel: 'Thinking & Steps',
    copy: 'Copy',
    copied: 'Copied',
    helpful: 'Helpful',
    notHelpful: 'Needs work',
    feedbackSent: 'Feedback saved',
    untitledChat: 'New Chat',
    loading: 'Loading…',
    refresh: 'Refresh',
    add: 'Add',
    save: 'Save',
    saved: 'Saved',
    deleted: 'Deleted',
    close: 'Close',
    open: 'Open',
    inspect: 'Inspect',
    download: 'Download',
    approve: 'Approve',
    deny: 'Deny',
    enabled: 'Enabled',
    disabled: 'Disabled',
    paused: 'Paused',
    pause: 'Pause',
    resume: 'Resume',
    done: 'Done',
    active: 'Active',
    yes: 'Yes',
    no: 'No',
    idle: 'Idle',
    running: 'Running',
    enterName: 'Please enter a name',
    enterRequired: 'Please fill required fields',
    searchDesc: 'Search local conversations and the cross-session knowledge index.',
    searchPlaceholder: 'Search messages or knowledge…',
    searchEmptyTitle: 'Start searching',
    searchEmptyDesc: 'Enter keywords to search chat history and knowledge.',
    localMatches: 'Local Chat Matches',
    knowledgeMatches: 'Knowledge Index Matches',
    noKnowledgeHits: 'No knowledge index matches',
    connectorsDesc: 'Manage connected MCP servers and external tools.',
    connectorName: 'Connector name',
    noConnectors: 'No custom connectors yet',
    noConnectorsDesc: 'Add a connector name and URL above.',
    skillsDesc: 'View and manage reusable task skills.',
    skillName: 'Skill name',
    skillDescPlaceholder: 'Skill instructions or description…',
    noSkills: 'No skills yet',
    noSkillsDesc: 'Create a custom skill to reuse in chat.',
    useInChat: 'Use in chat',
    scheduledDesc: 'Configure recurring automated tasks.',
    scheduleTitle: 'Job title',
    schedulePrompt: 'Task prompt…',
    noScheduled: 'No scheduled jobs',
    noScheduledDesc: 'Create a scheduled job for recurring updates.',
    libraryDesc: 'Manage saved snippets and task artifacts.',
    libraryItemTitle: 'Title',
    libraryItemContent: 'Content or URL…',
    noLibrary: 'Library is empty',
    noLibraryDesc: 'Save notes, links, or reference snippets.',
    artifactsSection: 'Task Artifacts',
    goalsDesc: 'Track long-term goals and milestones.',
    goalPlaceholder: 'Add a new goal…',
    noGoals: 'No goals yet',
    noGoalsDesc: 'Add goals to keep the assistant aligned.',
    inboxDesc: 'Review scheduled reports and system notifications.',
    notification: 'Notification',
    read: 'Read',
    markRead: 'Mark read',
    markAllRead: 'Mark all read',
    allMarkedRead: 'All marked read',
    noInbox: 'Inbox is empty',
    noInboxDesc: 'New task updates and alerts will appear here.',
    usageDesc: 'Inspect engine health, task volume, and token usage.',
    engineMode: 'Engine Mode',
    totalTasks: 'Total Tasks',
    totalTokens: 'Total Tokens',
    browserReady: 'Browser Ready',
    dailyBreakdown: 'Daily Breakdown',
    tasksUnit: 'tasks',
    identityDesc: 'Customize assistant name and SOUL system persona.',
    assistantName: 'Assistant Name',
    soulLabel: 'SOUL / System Instructions',
    soulPlaceholder: 'Describe tone, preferences, and rules…',
    resetDefault: 'Reset default',
    resetDone: 'Identity reset to default',
    memoryDesc: 'Manage persistent facts and preferences across sessions.',
    memoryPlaceholder: 'Add a memory item…',
    memorySummary: 'Profile Summary',
    memorySummaryPlaceholder: 'High-level background and preferences…',
    noMemory: 'No memory items yet',
    noMemoryDesc: 'Add preferences so MioAgent remembers them.',
    liveStatus: 'Engine Status',
    openBrowser: 'Open Live Browser',
    focusBrowser: 'Browser Active',
    recentSteps: 'Recent Steps',
    activityLog: 'Activity Log',
    noActivity: 'No activity yet',
    sandboxRequestTitle: 'Assistant requests a real browser',
    actionApproval: 'Action Approval Required',
    autoApproveMode: 'Auto-approve browser sandbox',
    noPendingApprovals: 'No pending approvals',
    noDocs: 'No documents yet',
    noDocsDesc: 'Collaborative documents created by the agent appear here.',
    noTraces: 'No task traces yet',
    traceTitle: 'Task Trace',
    appearance: 'Appearance & Language',
    language: 'Language',
    accountSection: 'Account & Authentication',
    passwordPlaceholder: 'Password (optional)',
    switchUser: 'Switch User',
    login: 'Log in',
    register: 'Register',
    switchedUser: 'Switched user',
    enterPassword: 'Enter password',
    loginSuccess: 'Logged in',
    registerSuccess: 'Registered & logged in',
    dataManagement: 'Data Management',
    exportData: 'Export Data JSON',
    exported: 'Exported JSON',
    clearChats: 'Clear Local Chats',
    clearedChats: 'Local chats cleared',
    planDraftTitle: 'Plan Draft',
    approvePlan: 'Approve & Run',
    rejectPlan: 'Reject',
    questionTitle: 'Assistant needs your input',
    submitAnswer: 'Submit',
    browserLive: 'Live Browser Viewport',
    takeControl: 'Take Control',
    handBack: 'Hand Back',
    closeBrowser: 'Close Browser',
    go: 'Go',
    waitingFrames: 'Waiting for browser frames…',
    compacted: 'Conversation compacted',
    uploaded: 'File uploaded',
    cancelled: 'Task cancelled',
    authWelcome: 'Welcome to MioAgent',
    authSubtitle: 'Multi-tenant isolated workspace: sign in to sync memory, goals, and custom MCP across devices, or click below to continue without an account.',
    authTabLogin: 'Sign In',
    authTabRegister: 'Create Account',
    authUserPlaceholder: 'Username (e.g. alice)',
    authPassLoginPlaceholder: 'Password',
    authPassRegisterPlaceholder: 'Set password (min 6 chars)',
    authRequiredErr: 'Please enter username and password',
    authFailedErr: 'Authentication failed',
    authBtnLogin: 'Sign In',
    authBtnRegister: 'Create Account & Sign In',
    authDivider: 'or start immediately',
    authGuestTitle: 'Continue Without Account',
    authGuestSub: 'Isolated by client IP · Unlimited free testing (100% DeepSeek-equivalent quota)',
    authGuestFail: 'Failed to start accountless session',
    authGuestToast: 'Entered accountless mode (isolated by IP)',
    quotaTitle: 'Usage Quota (DeepSeek-Equivalent)',
    quotaUnlimited: 'Unlimited Testing',
    quotaRemaining: 'Remaining',
    quotaUsedLabel: 'Used DeepSeek-eq Tokens',
    quotaRawLabel: 'Raw',
    quotaTasksUnit: 'tasks',
    quotaDesc: 'Measured against a DeepSeek 1.0× baseline with per-model multipliers; unlimited (100%) during testing.',
    accountLoggedIn: 'Signed in as',
    accountLoggedInDesc: 'Active account session with isolated memory, goals, and custom MCP connectors.',
    accountGuestTitle: 'Accountless Mode (IP-Bound)',
    accountGuestDesc: 'Isolated by your current IP; sign in or create an account anytime to sync across devices.',
    logoutBtn: 'Sign Out',
    logoutToast: 'Signed out',
    loginOrRegister: 'Sign In / Register',
    switchIdentity: 'Switch Identity',
  },
};

/* ==========================================================================
   Core State & Persistence
   ========================================================================== */
const identity = createIdentity();
const api = createApiClient({ identity });

function readLS(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    return raw !== null ? raw : fallback;
  } catch {
    return fallback;
  }
}

function writeLS(key, value) {
  try {
    localStorage.setItem(key, String(value));
  } catch {
    /* ignore */
  }
}

function loadThreads() {
  try {
    const parsed = JSON.parse(readLS(THREADS_KEY, '[]'));
    if (Array.isArray(parsed) && parsed.length) return parsed;
  } catch {
    /* ignore */
  }
  return [{ id: identity.getConversationId(), title: '', messages: [], updatedAt: Date.now() }];
}

function normalizeLangTag(raw) {
  const s = String(raw || '').trim().toLowerCase();
  if (!s) return '';
  if (s.startsWith('en')) return 'en';
  if (s === 'zh-cn' || s === 'zh-sg' || s === 'zh-hans' || s.includes('hans')) return 'zh-CN';
  if (s.startsWith('zh')) return 'zh-TW';
  return '';
}

function detectInitialLanguage() {
  // 1. Explicit URL parameter ?lang=en|zh-TW|zh-CN
  try {
    const urlLang = normalizeLangTag(new URLSearchParams(window.location.search).get('lang'));
    if (urlLang && I18N[urlLang]) {
      writeLS(LANG_KEY, urlLang);
      return urlLang;
    }
  } catch { /* ignore */ }

  // 2. Saved localStorage preference
  const saved = readLS(LANG_KEY, '');
  if (saved && I18N[saved]) return saved;

  // 3. Browser Accept-Language / navigator.languages priority list
  try {
    const langs = Array.isArray(navigator.languages) && navigator.languages.length
      ? navigator.languages
      : [navigator.language || navigator.userLanguage || ''];
    for (const candidate of langs) {
      const matched = normalizeLangTag(candidate);
      if (matched && I18N[matched]) {
        writeLS(LANG_KEY, matched);
        return matched;
      }
    }
  } catch { /* ignore */ }

  // 4. Timezone heuristic fallback
  try {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || '';
    if (tz === 'Asia/Taipei' || tz === 'Asia/Hong_Kong' || tz === 'Asia/Macau') {
      writeLS(LANG_KEY, 'zh-TW');
      return 'zh-TW';
    }
    if (tz === 'Asia/Shanghai' || tz === 'Asia/Chongqing' || tz === 'Asia/Harbin' || tz === 'Asia/Urumqi') {
      writeLS(LANG_KEY, 'zh-CN');
      return 'zh-CN';
    }
  } catch { /* ignore */ }

  // 5. International fallback
  writeLS(LANG_KEY, 'en');
  return 'en';
}

const state = {
  theme: readLS(THEME_KEY, 'light') === 'dark' ? 'dark' : 'light',
  lang: detectInitialLanguage(),
  sidebarCollapsed: readLS(SIDEBAR_KEY, '0') === '1',
  view: 'chat',
  inspectorOpen: false,
  inspectorTab: 'live',
  threads: loadThreads(),
  activeThreadId: '',
  models: [],
  selectedModel: '',
  thinkingEnabled: false,
  thinkingEffort: 'medium',
  planMode: false,
  attachments: [],
  health: null,
  running: false,
  phase: '',
  activeTaskId: '',
  thinkingText: '',
  steps: [],
  logs: [],
  pendingSandbox: [],
  pendingApprovals: [],
  pendingPlans: [],
  pendingQuestion: null,
  unreadInbox: 0,
  draftPrompt: '',
  searchQuery: '',
  browserSession: null, // { sessionId, token, wsPath, url, owner, tabs }
};

state.activeThreadId = state.threads[0].id;
identity.setConversationId(state.activeThreadId);

function t(key) {
  return (I18N[state.lang] && I18N[state.lang][key]) || I18N['zh-TW'][key] || key;
}

function saveThreads() {
  writeLS(THREADS_KEY, JSON.stringify(state.threads.slice(0, 30)));
}

function currentThread() {
  let th = state.threads.find((x) => x.id === state.activeThreadId);
  if (!th) {
    th = { id: identity.getConversationId(), title: '', messages: [], updatedAt: Date.now() };
    state.threads.unshift(th);
    state.activeThreadId = th.id;
  }
  return th;
}

function addLog(text) {
  state.logs.push({ text, ts: Date.now() });
  if (state.logs.length > 80) state.logs.shift();
}

/* ==========================================================================
   Toast & Modal Layer
   ========================================================================== */
const toastStack = h('div', { class: 'toast-stack' });
const modalScrim = h('div', { class: 'modal-scrim hidden' });
document.body.append(toastStack, modalScrim);

function toast(text, isErr = false) {
  const node = h('div', { class: `toast ${isErr ? 'err' : ''}`, text });
  toastStack.append(node);
  setTimeout(() => node.remove(), 3400);
}

let modalBlocking = false;

function closeModal(force = false) {
  if (modalBlocking && !force) return;
  modalBlocking = false;
  modalScrim.classList.add('hidden');
  modalScrim.textContent = '';
}

function openModal(title, bodyNode, opts = {}) {
  modalBlocking = Boolean(opts && opts.blocking);
  modalScrim.textContent = '';
  modalScrim.classList.remove('hidden');
  const headChildren = [h('div', { class: 'modal-title', text: title })];
  if (!modalBlocking) {
    headChildren.push(h('button', { class: 'icon-btn', onClick: () => closeModal(true), 'aria-label': t('close') }, icon('x', 16)));
  }
  const card = h(
    'div',
    { class: 'modal-card', onClick: (e) => e.stopPropagation() },
    h('div', { class: 'modal-head' }, ...headChildren),
    h('div', { class: 'modal-body' }, bodyNode),
  );
  modalScrim.append(card);
}

modalScrim.addEventListener('click', () => closeModal(false));

/* ==========================================================================
   Control WebSocket & Live Browser MirrorSocket
   ========================================================================== */
let controlWs = null;
let controlWsGen = 0;
let controlReconnectTimer = null;
let mirrorSocket = null;
let browserCanvasEl = null;

function closeControlWs() {
  controlWsGen += 1;
  if (controlReconnectTimer) {
    clearTimeout(controlReconnectTimer);
    controlReconnectTimer = null;
  }
  if (controlWs) {
    try { controlWs.close(); } catch { /* ignore */ }
    controlWs = null;
  }
}

async function syncPendingSandbox() {
  try {
    const res = await api.listPendingSandboxRequests(identity.getConversationId());
    const list = Array.isArray(res?.requests) ? res.requests : Array.isArray(res?.items) ? res.items : [];
    state.pendingSandbox = list;
    renderChatMessagesOnly();
    if (state.inspectorOpen && state.inspectorTab === 'approvals') renderInspector();
  } catch {
    /* ignore */
  }
}

async function connectControlWs() {
  closeControlWs();
  const gen = controlWsGen;
  try {
    const payload = await api.createSandboxControl();
    const token = typeof payload?.token === 'string' ? payload.token : '';
    if (!token || gen !== controlWsGen) return;
    const convId = identity.getConversationId();
    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const url = `${proto}//${window.location.host}/ws/mirror/control/${encodeURIComponent(convId)}`;
    const ws = new WebSocket(url, [`bearer.${token}`]);
    controlWs = ws;
    ws.addEventListener('open', () => {
      if (gen !== controlWsGen) return;
      void syncPendingSandbox();
    });
    ws.addEventListener('message', (ev) => {
      if (gen !== controlWsGen || typeof ev.data !== 'string') return;
      let msg;
      try { msg = JSON.parse(ev.data); } catch { return; }
      if (!msg || typeof msg.type !== 'string') return;
      if (msg.type === 'hello' && msg.channel === 'sandbox.control') return;
      handleServerEvent(msg);
    });
    ws.addEventListener('close', () => {
      if (gen !== controlWsGen) return;
      controlWs = null;
      controlReconnectTimer = setTimeout(() => void connectControlWs(), 3000);
    });
  } catch {
    controlReconnectTimer = setTimeout(() => void connectControlWs(), 5000);
  }
}

function attachMirrorSocket(session) {
  detachMirrorSocket();
  if (!session || !session.sessionId || !session.token) return;
  mirrorSocket = new MirrorSocket({
    sessionId: session.sessionId,
    token: session.token,
    wsPath: session.wsPath,
  });
  mirrorSocket.on('frame', ({ jpeg }) => {
    if (!browserCanvasEl || !jpeg) return;
    const blob = new Blob([jpeg], { type: 'image/jpeg' });
    createImageBitmap(blob)
      .then((bmp) => {
        if (!browserCanvasEl) { bmp.close(); return; }
        browserCanvasEl.width = bmp.width;
        browserCanvasEl.height = bmp.height;
        const ctx2d = browserCanvasEl.getContext('2d');
        if (ctx2d) ctx2d.drawImage(bmp, 0, 0);
        bmp.close();
        const ph = browserCanvasEl.parentElement?.querySelector('.browser-placeholder');
        if (ph) ph.style.display = 'none';
      })
      .catch(() => { /* ignore */ });
  });
  mirrorSocket.on('json', (msg) => {
    if (msg.type === 'status') {
      if (state.browserSession) {
        if (msg.url) state.browserSession.url = msg.url;
        if (msg.owner) state.browserSession.owner = msg.owner;
        if (Array.isArray(msg.tabs)) state.browserSession.tabs = msg.tabs;
        renderBrowserStageOnly();
      }
    } else {
      handleServerEvent(msg);
    }
  });
  try {
    mirrorSocket.connect();
  } catch {
    /* ignore */
  }
}

function detachMirrorSocket() {
  if (mirrorSocket) {
    try { mirrorSocket.close(); } catch { /* ignore */ }
    mirrorSocket = null;
  }
}

/* ==========================================================================
   Server Event Handler (Streaming Markdown, Steps, Thinking, Approvals, Sandbox)
   ========================================================================== */
function upsertAssistantMessage({ messageId, delta, text, suggestions, usage }) {
  const th = currentThread();
  const id = messageId || `agent-${state.activeTaskId || Date.now()}`;
  let msg = th.messages.find((m) => m.id === id);
  if (!msg) {
    msg = {
      id,
      role: 'agent',
      text: '',
      thinking: state.thinkingText || '',
      steps: state.steps.slice(),
      suggestions: [],
      ts: Date.now(),
    };
    th.messages.push(msg);
  }
  if (delta) msg.text += String(delta);
  if (text) msg.text = String(text);
  if (state.thinkingText) msg.thinking = state.thinkingText;
  if (state.steps.length) msg.steps = state.steps.slice();
  if (Array.isArray(suggestions) && suggestions.length) msg.suggestions = suggestions;
  if (usage) msg.usage = usage;
  th.updatedAt = Date.now();
  saveThreads();
  renderChatMessagesOnly();
}

function handleServerEvent(msg) {
  switch (msg.type) {
    case 'chat.delta': {
      if (msg.delta) {
        upsertAssistantMessage({ messageId: msg.messageId || msg.id, delta: msg.delta });
      }
      break;
    }
    case 'chat.message': {
      const role = msg.role === 'user' ? 'user' : 'agent';
      if (role === 'agent') {
        upsertAssistantMessage({
          messageId: msg.messageId || msg.id,
          text: msg.text || '',
          delta: !msg.text ? msg.delta : '',
          suggestions: msg.suggestions || msg.options,
          usage: msg.usage,
        });
      }
      break;
    }
    case 'thinking':
    case 'reasoning':
    case 'agent.thinking':
    case 'thinking.delta':
    case 'reasoning.delta': {
      const chunk = msg.delta || msg.text || '';
      if (msg.type.endsWith('.delta') || msg.stream === 'delta') state.thinkingText += chunk;
      else if (chunk) state.thinkingText = chunk;
      const th = currentThread();
      const last = th.messages[th.messages.length - 1];
      if (last && last.role === 'agent') {
        last.thinking = state.thinkingText;
      }
      renderChatMessagesOnly();
      break;
    }
    case 'task.step': {
      const stepId = msg.stepId || `step-${Date.now()}`;
      const existing = state.steps.find((s) => s.stepId === stepId);
      const entry = {
        stepId,
        title: msg.title || 'Step',
        status: msg.status || 'running',
        detail: msg.detail || '',
      };
      if (existing) Object.assign(existing, entry);
      else state.steps.push(entry);
      addLog(`[${entry.status}] ${entry.title}`);
      const th = currentThread();
      const last = th.messages[th.messages.length - 1];
      if (last && last.role === 'agent') last.steps = state.steps.slice();
      renderChatMessagesOnly();
      if (state.inspectorOpen && state.inspectorTab === 'live') renderInspector();
      break;
    }
    case 'agent.phase': {
      const phase = String(msg.phase || msg.status || '').toLowerCase();
      state.phase = phase;
      const terminal = ['done', 'completed', 'idle', 'error', 'failed', 'cancelled', 'canceled'].includes(phase);
      state.running = !terminal;
      addLog(`Phase: ${phase}`);
      updateTopbarStatus();
      updateComposerButton();
      if (state.inspectorOpen && state.inspectorTab === 'live') renderInspector();
      break;
    }
    case 'sandbox.request': {
      const reqId = msg.requestId || msg.id;
      if (reqId && !state.pendingSandbox.some((r) => r.requestId === reqId)) {
        state.pendingSandbox.push({
          requestId: reqId,
          reason: msg.reason || msg.message || '',
          url: msg.url || '',
          host: msg.host || '',
        });
      }
      addLog(`Sandbox approval requested: ${msg.url || msg.host || reqId}`);
      renderChatMessagesOnly();
      if (state.inspectorOpen) renderInspector();
      break;
    }
    case 'sandbox.ready': {
      state.pendingSandbox = state.pendingSandbox.filter((r) => r.requestId !== msg.requestId);
      if (msg.sessionId && msg.token) {
        state.browserSession = {
          sessionId: msg.sessionId,
          token: msg.token,
          wsPath: msg.wsPath,
          url: msg.url || '',
          owner: 'agent',
          tabs: [],
        };
        attachMirrorSocket(state.browserSession);
        renderBrowserStageOnly();
      }
      renderChatMessagesOnly();
      break;
    }
    case 'sandbox.idle':
    case 'sandbox.release':
    case 'sandbox.denied': {
      if (msg.requestId) state.pendingSandbox = state.pendingSandbox.filter((r) => r.requestId !== msg.requestId);
      if (msg.type === 'sandbox.release') {
        detachMirrorSocket();
        state.browserSession = null;
        renderBrowserStageOnly();
      }
      renderChatMessagesOnly();
      break;
    }
    case 'approval.required': {
      const id = msg.approvalId || msg.id;
      if (id && !state.pendingApprovals.some((a) => a.id === id)) {
        state.pendingApprovals.push({ id, title: msg.title || msg.action || t('actionApproval'), detail: msg.detail || msg.reason || '' });
      }
      renderChatMessagesOnly();
      if (state.inspectorOpen) renderInspector();
      break;
    }
    case 'plan.draft': {
      const id = msg.planId || msg.id || `plan-${Date.now()}`;
      state.pendingPlans = [{ id, text: msg.planText || msg.text || msg.plan || '' }];
      renderChatMessagesOnly();
      break;
    }
    case 'agent.question': {
      state.pendingQuestion = {
        taskId: msg.taskId || state.activeTaskId,
        questionId: msg.questionId || msg.id,
        question: msg.question || msg.text || '',
        options: Array.isArray(msg.options) ? msg.options : [],
      };
      renderChatMessagesOnly();
      break;
    }
    case 'activity.log': {
      if (msg.message || msg.text) {
        addLog(msg.message || msg.text);
        if (state.inspectorOpen && state.inspectorTab === 'live') renderInspector();
      }
      break;
    }
    default:
      break;
  }
}

/* ==========================================================================
   User Actions (Send, Cancel, Approvals, Browser, Upload, Compact)
   ========================================================================== */
async function sendPrompt(rawText) {
  const prompt = String(rawText || '').trim();
  if (!prompt || state.running) return;
  const th = currentThread();
  if (!th.title) th.title = prompt.slice(0, 28);
  th.messages.push({ id: `u-${Date.now()}`, role: 'user', text: prompt, ts: Date.now() });
  th.updatedAt = Date.now();
  saveThreads();

  state.running = true;
  state.phase = 'running';
  state.thinkingText = '';
  state.steps = [];
  state.pendingQuestion = null;
  renderSidebar();
  renderChatMessagesOnly();
  updateTopbarStatus();
  updateComposerButton();

  try {
    const activeModel = state.models.find((m) => (typeof m === 'string' ? m : m.id) === state.selectedModel);
    const cap = activeModel && typeof activeModel === 'object' ? activeModel.thinkingCapability : null;
    let thinkingPayload;
    if (cap && cap.mode === 'toggleable') thinkingPayload = { enabled: state.thinkingEnabled };
    else if (cap && cap.mode === 'effort') thinkingPayload = { effort: state.thinkingEffort };
    const body = {
      prompt,
      conversationId: identity.getConversationId(),
      model: state.selectedModel || undefined,
      thinking: thinkingPayload,
      lang: state.lang,
      planMode: state.planMode ? 'draft' : undefined,
      attachments: state.attachments.length ? state.attachments.map((a) => a.id || a.path || a.name) : undefined,
    };
    state.attachments = [];
    renderAttachments();

    const res = await api.createTask(body);
    state.activeTaskId = res?.taskId || res?.id || '';
    addLog(`Task started: ${state.activeTaskId || 'ok'}`);

    // If gateway returned an immediate synchronous reply alongside WS
    const reply = res?.reply || res?.answer || res?.message;
    if (typeof reply === 'string' && reply.trim()) {
      upsertAssistantMessage({ messageId: res.messageId || `sync-${Date.now()}`, text: reply.trim() });
      state.running = false;
      state.phase = 'done';
      updateTopbarStatus();
      updateComposerButton();
    }
  } catch (err) {
    state.running = false;
    state.phase = 'error';
    const msg = describeApiError(err);
    upsertAssistantMessage({ messageId: `err-${Date.now()}`, text: `**Error:** ${msg}` });
    toast(msg, true);
    updateTopbarStatus();
    updateComposerButton();
  }
}

async function cancelRunningTask() {
  try {
    await api.cancelAgent(state.activeTaskId || undefined);
    state.running = false;
    state.phase = 'cancelled';
    toast(t('cancelled'));
    updateTopbarStatus();
    updateComposerButton();
  } catch (err) {
    toast(describeApiError(err), true);
  }
}

async function approveSandboxReq(requestId) {
  try {
    const res = await api.approveSandbox(requestId, { remember: false });
    state.pendingSandbox = state.pendingSandbox.filter((r) => r.requestId !== requestId);
    if (res?.sessionId && res?.token) {
      state.browserSession = {
        sessionId: res.sessionId,
        token: res.token,
        wsPath: res.wsPath,
        url: res.url || '',
        owner: 'agent',
        tabs: [],
      };
      attachMirrorSocket(state.browserSession);
      renderBrowserStageOnly();
    }
    renderChatMessagesOnly();
    if (state.inspectorOpen) renderInspector();
  } catch (err) {
    toast(describeApiError(err), true);
  }
}

async function denySandboxReq(requestId) {
  try {
    await api.denySandbox(requestId, {});
    state.pendingSandbox = state.pendingSandbox.filter((r) => r.requestId !== requestId);
    renderChatMessagesOnly();
    if (state.inspectorOpen) renderInspector();
  } catch (err) {
    toast(describeApiError(err), true);
  }
}

async function decideActionApproval(id, approved) {
  try {
    await api.decideApproval(id, { approved });
    state.pendingApprovals = state.pendingApprovals.filter((a) => a.id !== id);
    renderChatMessagesOnly();
    if (state.inspectorOpen) renderInspector();
  } catch (err) {
    toast(describeApiError(err), true);
  }
}

async function openBrowserManual() {
  if (state.browserSession) {
    state.view = 'chat';
    renderAll();
    return;
  }
  try {
    const res = await api.createSession({ url: 'https://www.google.com' });
    if (res?.sessionId && res?.token) {
      state.browserSession = {
        sessionId: res.sessionId,
        token: res.token,
        wsPath: res.wsPath,
        url: res.url || 'https://www.google.com',
        owner: 'human',
        tabs: [],
      };
      attachMirrorSocket(state.browserSession);
      state.view = 'chat';
      renderAll();
    }
  } catch (err) {
    toast(describeApiError(err), true);
  }
}

/* ==========================================================================
   DOM Skeleton & Rendering
   ========================================================================== */
const appRoot = document.getElementById('app');

let sidebarEl, topbarTitleEl, statusPillEl, statusTextEl, themeBtnEl, langBtnEl, inspectorBtnEl;
let viewContainerEl, inspectorEl, inspectorBodyEl;
let chatStageEl, chatColumnEl, browserHostEl, composerInputEl, attachmentsEl, sendBtnEl, planPillEl, modelSelectEl;

const NAV_PRIMARY = () => [
  { id: 'chat', label: t('navChat'), icon: 'chat' },
  { id: 'search', label: t('navSearch'), icon: 'search' },
  { id: 'connectors', label: t('navConnectors'), icon: 'connectors' },
  { id: 'skills', label: t('navSkills'), icon: 'skills' },
];

const NAV_WORKSPACE = () => [
  { id: 'scheduled', label: t('navScheduled'), icon: 'scheduled' },
  { id: 'library', label: t('navLibrary'), icon: 'library' },
  { id: 'goals', label: t('navGoals'), icon: 'goals' },
  { id: 'inbox', label: t('navInbox'), icon: 'inbox', badge: state.unreadInbox || 0 },
  { id: 'usage', label: t('navUsage'), icon: 'usage' },
  { id: 'identity', label: t('navIdentity'), icon: 'identity' },
  { id: 'memory', label: t('navMemory'), icon: 'memory' },
];

function persistPreferencesToBackend(partial) {
  if (!state.auth || !state.auth.authenticated) return;
  const tok = identity.getSessionToken();
  fetch('/api/mirror/preferences', {
    method: 'PUT',
    headers: {
      'Content-Type': 'application/json',
      'X-Tenant-Id': identity.getTenantId(),
      'X-User-Id': identity.getUserId(),
      ...(tok ? { 'X-Session-Token': tok } : {}),
    },
    body: JSON.stringify(partial),
  }).catch(() => { /* ignore */ });
}

function applyTheme() {
  document.documentElement.dataset.theme = state.theme;
  document.documentElement.lang = state.lang;
  writeLS(THEME_KEY, state.theme);
}

function setTheme(next, syncRemote = true) {
  state.theme = next === 'dark' ? 'dark' : 'light';
  applyTheme();
  if (syncRemote) persistPreferencesToBackend({ theme: state.theme });
  renderAll();
}

function toggleTheme() {
  setTheme(state.theme === 'dark' ? 'light' : 'dark');
}

function setLang(next, syncRemote = true) {
  if (!I18N[next]) return;
  state.lang = next;
  document.documentElement.lang = next;
  writeLS(LANG_KEY, next);
  if (syncRemote) persistPreferencesToBackend({ lang: next });
  renderAll();
}

function cycleLang() {
  const order = ['zh-TW', 'zh-CN', 'en'];
  const idx = (order.indexOf(state.lang) + 1) % order.length;
  setLang(order[idx]);
}

function setView(next) {
  state.view = next;
  renderSidebar();
  renderTopbar();
  renderMainView();
}

function newChat() {
  const newId = identity.newConversation();
  const th = { id: newId, title: '', messages: [], updatedAt: Date.now() };
  state.threads.unshift(th);
  state.activeThreadId = newId;
  state.thinkingText = '';
  state.steps = [];
  state.pendingPlans = [];
  state.pendingQuestion = null;
  saveThreads();
  void connectControlWs();
  setView('chat');
}

function selectThread(id) {
  const th = state.threads.find((x) => x.id === id);
  if (!th) return;
  state.activeThreadId = th.id;
  identity.setConversationId(th.id);
  void connectControlWs();
  setView('chat');
}

function deleteThread(id) {
  state.threads = state.threads.filter((x) => x.id !== id);
  if (!state.threads.length) {
    newChat();
    return;
  }
  if (state.activeThreadId === id) {
    state.activeThreadId = state.threads[0].id;
    identity.setConversationId(state.activeThreadId);
    void connectControlWs();
  }
  saveThreads();
  renderSidebar();
  if (state.view === 'chat') renderChatMessagesOnly();
}

function getPageCtx() {
  return {
    api,
    identity,
    state,
    t,
    toast,
    navItems: [...NAV_PRIMARY(), ...NAV_WORKSPACE()],
    setTheme,
    toggleTheme,
    setLang,
    setView,
    newChat,
    openChat: (threadId) => {
      if (threadId) selectThread(threadId);
      else setView('chat');
    },
    toggleInspector: () => {
      state.inspectorOpen = !state.inspectorOpen;
      renderInspector();
      renderTopbar();
    },
    openSettings: () => openSettingsModal(getPageCtx()),
    openAuthGate: () => openAuthGateModal(getPageCtx()),
    refreshAuthState,
    openModal,
    closeModal,
    openBrowserManual,
    approveSandboxReq,
    denySandboxReq,
    decideActionApproval,
    clearLocalChats: () => {
      state.threads = [];
      newChat();
    },
    resetOnLogout: () => {
      closeControlWs();
      detachMirrorSocket();
      state.browserSession = null;
      browserCanvasEl = null;
      state.auth = { authenticated: false, mode: 'none', userId: null };
      state.quota = null;
      state.unreadInbox = 0;
      state.inspectorOpen = false;
      state.running = false;
      state.phase = '';
      state.activeTaskId = '';
      state.thinkingText = '';
      state.steps = [];
      state.pendingSandbox = [];
      state.pendingApprovals = [];
      state.pendingPlans = [];
      state.pendingQuestion = null;
      const freshId = identity.newConversation();
      state.threads = [{ id: freshId, title: '', messages: [], updatedAt: Date.now() }];
      state.activeThreadId = freshId;
      saveThreads();
      state.view = 'chat';
      renderAll();
    },
    onIdentityChanged: () => {
      void connectControlWs();
      void bootRemoteMeta();
      renderSidebar();
    },
  };
}

function renderSidebar() {
  if (!sidebarEl) return;
  sidebarEl.textContent = '';

  const brandRow = h(
    'div',
    { class: 'brand-row' },
    h(
      'a',
      {
        class: 'brand',
        href: '#',
        title: 'MioAgent',
        onClick: (e) => {
          e.preventDefault();
          setView('chat');
        },
      },
      h('img', { class: 'brand-mark', src: './assets/mio-avatar.svg', alt: 'MioAgent' }),
      h(
        'div',
        { class: 'brand-meta' },
        h('span', { class: 'brand-name', text: 'MioAgent' }),
        h('span', { class: 'brand-edition', text: state.theme === 'dark' ? t('editionNight') : t('editionDay') }),
      ),
    ),
    h(
      'button',
      {
        class: 'icon-btn',
        title: state.sidebarCollapsed ? 'Expand sidebar' : 'Collapse sidebar',
        'aria-label': 'Toggle sidebar',
        onClick: () => {
          state.sidebarCollapsed = !state.sidebarCollapsed;
          writeLS(SIDEBAR_KEY, state.sidebarCollapsed ? '1' : '0');
          appRoot.classList.toggle('sidebar-collapsed', state.sidebarCollapsed);
        },
      },
      icon('panelLeft', 16),
    ),
  );

  const newBtn = h(
    'button',
    { class: 'btn-new', title: t('newChat'), onClick: newChat },
    icon('plus', 16),
    h('span', { class: 'btn-new-label', text: t('newChat') }),
  );

  const scroll = h('div', { class: 'sidebar-scroll' });
  for (const item of NAV_PRIMARY()) {
    scroll.append(
      h(
        'button',
        {
          class: `nav-item ${state.view === item.id ? 'active' : ''}`,
          title: item.label,
          onClick: () => setView(item.id),
        },
        icon(item.icon, 16),
        h('span', { class: 'nav-label', text: item.label }),
      ),
    );
  }

  scroll.append(h('div', { class: 'nav-section-label', text: t('workspaceGroup') }));
  for (const item of NAV_WORKSPACE()) {
    scroll.append(
      h(
        'button',
        {
          class: `nav-item ${state.view === item.id ? 'active' : ''}`,
          title: item.label,
          onClick: () => setView(item.id),
        },
        icon(item.icon, 16),
        h('span', { class: 'nav-label', text: item.label }),
        item.badge ? h('span', { class: 'nav-badge', text: String(item.badge) }) : null,
      ),
    );
  }

  const threadSec = h(
    'div',
    { class: 'thread-section' },
    h('div', { class: 'nav-section-label', text: t('recentThreads') }),
    h(
      'div',
      { class: 'thread-list' },
      ...state.threads.slice(0, 12).map((th) =>
        h(
          'div',
          {
            class: `thread-item ${state.view === 'chat' && state.activeThreadId === th.id ? 'active' : ''}`,
            onClick: () => selectThread(th.id),
          },
          icon('chat', 14),
          h('span', { class: 'thread-title', text: th.title || t('untitledChat') }),
          h(
            'button',
            {
              class: 'thread-del',
              title: t('deleted'),
              onClick: (e) => {
                e.stopPropagation();
                deleteThread(th.id);
              },
            },
            icon('x', 13),
          ),
        ),
      ),
    ),
  );
  scroll.append(threadSec);

  const uid = identity.getUserId();
  const footer = h(
    'div',
    { class: 'sidebar-footer' },
    h(
      'button',
      {
        class: 'account-btn',
        title: uid,
        onClick: () => openSettingsModal(getPageCtx()),
      },
      h('span', { class: 'avatar-circle', text: uid.slice(0, 1).toUpperCase() }),
      h('span', { class: 'account-name', text: uid }),
    ),
    h(
      'button',
      {
        class: 'nav-item',
        title: t('settings'),
        onClick: () => openSettingsModal(getPageCtx()),
      },
      icon('settings', 16),
      h('span', { class: 'nav-label', text: t('settings') }),
    ),
  );

  sidebarEl.append(brandRow, newBtn, scroll, footer);
}

function updateTopbarStatus() {
  if (!statusPillEl || !statusTextEl) return;
  statusPillEl.className = 'status-pill';
  if (state.running) {
    statusPillEl.classList.add('busy');
    statusTextEl.textContent = t('engineBusy');
  } else if (state.health && state.health.ok !== false) {
    statusPillEl.classList.add('online');
    const mode = state.health.mode ? ` · ${state.health.mode}` : '';
    statusTextEl.textContent = `${t('engineOnline')}${mode}`;
  } else {
    statusTextEl.textContent = t('engineOffline');
  }
}

function renderTopbar() {
  if (!topbarTitleEl) return;
  const allNav = [...NAV_PRIMARY(), ...NAV_WORKSPACE()];
  const found = allNav.find((n) => n.id === state.view);
  topbarTitleEl.textContent = found ? found.label : t('navChat');
  updateTopbarStatus();

  if (themeBtnEl) {
    themeBtnEl.textContent = '';
    themeBtnEl.append(icon(state.theme === 'dark' ? 'sun' : 'moon', 14), state.theme === 'dark' ? t('themeDay') : t('themeNight'));
  }
  if (langBtnEl) {
    langBtnEl.textContent = state.lang === 'zh-TW' ? '繁' : state.lang === 'zh-CN' ? '简' : 'EN';
  }
  if (inspectorBtnEl) {
    inspectorBtnEl.textContent = '';
    inspectorBtnEl.classList.toggle('active', state.inspectorOpen);
    inspectorBtnEl.append(icon('panelRight', 14), t('inspectorTitle'));
  }
}

function renderBrowserStageOnly() {
  if (!browserHostEl) return;
  browserHostEl.textContent = '';
  const sess = state.browserSession;
  if (!sess) return;

  const urlIn = h('input', {
    class: 'browser-url',
    value: sess.url || '',
    placeholder: 'https://...',
  });
  const goUrl = async () => {
    const u = urlIn.value.trim();
    if (!u) return;
    try {
      await api.navigate(sess.sessionId, u, sess.token);
      sess.url = u;
    } catch (err) {
      toast(describeApiError(err), true);
    }
  };
  urlIn.addEventListener('keydown', (e) => { if (e.key === 'Enter') void goUrl(); });

  const canvas = h('canvas', { class: 'browser-canvas' });
  browserCanvasEl = canvas;

  const tabsBar = sess.tabs && sess.tabs.length
    ? h(
        'div',
        { class: 'browser-tabs' },
        ...sess.tabs.map((tab) =>
          h(
            'button',
            {
              class: `browser-tab ${tab.active ? 'active' : ''}`,
              onClick: async () => {
                try {
                  await api.activateTab(sess.sessionId, tab.targetId || tab.id, sess.token);
                } catch (err) {
                  toast(describeApiError(err), true);
                }
              },
            },
            tab.title || tab.url || 'Tab',
          ),
        ),
        h(
          'button',
          {
            class: 'browser-tab',
            onClick: async () => {
              try {
                await api.createTab(sess.sessionId, 'about:blank', sess.token);
              } catch (err) {
                toast(describeApiError(err), true);
              }
            },
          },
          icon('plus', 13),
        ),
      )
    : null;

  browserHostEl.append(
    h(
      'div',
      { class: 'browser-stage' },
      h(
        'div',
        { class: 'browser-bar' },
        icon('monitor', 15),
        urlIn,
        h('button', { class: 'btn btn-sm', onClick: () => void goUrl() }, t('go')),
        h(
          'button',
          {
            class: 'btn btn-sm',
            onClick: async () => {
              const nextOwner = sess.owner === 'human' ? 'agent' : 'human';
              try {
                await api.setControl(sess.sessionId, nextOwner, '', sess.token);
                sess.owner = nextOwner;
                renderBrowserStageOnly();
              } catch (err) {
                toast(describeApiError(err), true);
              }
            },
          },
          icon('hand', 13),
          sess.owner === 'human' ? t('handBack') : t('takeControl'),
        ),
        h(
          'button',
          {
            class: 'btn btn-sm btn-danger',
            onClick: async () => {
              try {
                await api.destroySession(sess.sessionId, sess.token);
              } catch { /* ignore */ }
              detachMirrorSocket();
              state.browserSession = null;
              browserCanvasEl = null;
              renderBrowserStageOnly();
            },
          },
          icon('x', 13),
          t('closeBrowser'),
        ),
      ),
      tabsBar,
      h(
        'div',
        { class: 'browser-canvas-wrap' },
        canvas,
        h('div', { class: 'browser-placeholder' }, icon('monitor', 16), t('waitingFrames')),
      ),
    ),
  );
}

function renderAttachments() {
  if (!attachmentsEl) return;
  attachmentsEl.textContent = '';
  for (const a of state.attachments) {
    attachmentsEl.append(
      h(
        'span',
        { class: 'attachment-chip' },
        icon('paperclip', 12),
        a.name,
        h(
          'button',
          {
            class: 'icon-btn',
            style: { width: '16px', height: '16px' },
            onClick: () => {
              state.attachments = state.attachments.filter((x) => x !== a);
              renderAttachments();
            },
          },
          icon('x', 11),
        ),
      ),
    );
  }
}

function updateComposerButton() {
  if (!sendBtnEl) return;
  sendBtnEl.textContent = '';
  if (state.running) {
    sendBtnEl.className = 'btn-send stop';
    sendBtnEl.append(icon('stop', 13), t('stop'));
  } else {
    sendBtnEl.className = 'btn-send';
    sendBtnEl.append(t('send'), icon('send', 14));
  }
}

function renderChatMessagesOnly() {
  if (!chatColumnEl) return;
  chatColumnEl.textContent = '';
  const th = currentThread();
  const hasMessages = th.messages.length > 0;

  if (!hasMessages) {
    const cards = [
      { icon: 'film', title: t('card1Title'), desc: t('card1Desc'), prompt: t('card1Prompt') },
      { icon: 'utensils', title: t('card2Title'), desc: t('card2Desc'), prompt: t('card2Prompt') },
      { icon: 'building', title: t('card3Title'), desc: t('card3Desc'), prompt: t('card3Prompt') },
    ];
    chatColumnEl.append(
      h(
        'div',
        { class: 'hero' },
        h('div', { class: 'hero-kicker', text: state.theme === 'dark' ? t('heroKickerNight') : t('heroKickerDay') }),
        h('h1', { class: 'hero-title', text: state.theme === 'dark' ? t('heroTitleNight') : t('heroTitleDay') }),
        h('p', { class: 'hero-subtitle', text: t('heroSubtitle') }),
        h(
          'div',
          { class: 'prompt-grid' },
          ...cards.map((c) =>
            h(
              'button',
              {
                class: 'prompt-card',
                onClick: () => {
                  if (composerInputEl) {
                    composerInputEl.value = c.prompt;
                    composerInputEl.focus();
                  }
                },
              },
              h('span', { class: 'prompt-card-icon' }, icon(c.icon, 16)),
              h('div', { class: 'prompt-card-title', text: c.title }),
              h('div', { class: 'prompt-card-desc', text: c.desc }),
            ),
          ),
        ),
        h('div', { class: 'hero-trust' }, icon('shield', 14), t('trustNote')),
      ),
    );
  } else {
    for (const m of th.messages) {
      if (m.role === 'user') {
        chatColumnEl.append(
          h('div', { class: 'msg-row user' }, h('div', { class: 'msg-bubble', text: m.text })),
        );
      } else {
        const bubble = h('div', { class: 'msg-bubble' });
        bubble.append(
          h(
            'div',
            { class: 'msg-meta' },
            h('span', { class: 'msg-author', text: 'MioAgent' }),
            m.usage?.totalTokens ? h('span', { class: 'msg-badge', text: `${m.usage.totalTokens} tokens` }) : null,
          ),
        );

        if (m.thinking || (m.steps && m.steps.length)) {
          const body = h('div', { class: 'thinking-body', style: { display: 'none' } });
          if (m.thinking) body.append(h('div', { text: m.thinking }));
          if (m.steps && m.steps.length) {
            body.append(
              h(
                'div',
                { class: 'step-list' },
                ...m.steps.map((s) =>
                  h(
                    'div',
                    { class: `step-item ${s.status || ''}` },
                    h('span', { class: 'step-dot' }),
                    h('div', {}, h('strong', { text: s.title }), s.detail ? ` — ${String(s.detail).slice(0, 120)}` : ''),
                  ),
                ),
              ),
            );
          }
          const toggleBtn = h(
            'button',
            {
              class: 'thinking-toggle',
              onClick: () => {
                body.style.display = body.style.display === 'none' ? 'block' : 'none';
              },
            },
            icon('chevronRight', 13),
            `${t('thinkingLabel')}${m.steps?.length ? ` (${m.steps.length})` : ''}`,
          );
          bubble.append(h('div', { class: 'thinking-box' }, toggleBtn, body));
        }

        bubble.append(renderMarkdown(m.text || ''));

        if (Array.isArray(m.suggestions) && m.suggestions.length) {
          bubble.append(
            h(
              'div',
              { class: 'suggestions-row' },
              ...m.suggestions.slice(0, 4).map((sug) => {
                const label = typeof sug === 'string' ? sug : sug.label || sug.text || '';
                return h(
                  'button',
                  {
                    class: 'suggestion-chip',
                    onClick: () => void sendPrompt(label),
                  },
                  label,
                );
              }),
            ),
          );
        }

        bubble.append(
          h(
            'div',
            { class: 'msg-actions' },
            h(
              'button',
              {
                class: 'msg-action-btn',
                onClick: async () => {
                  try {
                    await navigator.clipboard.writeText(m.text || '');
                    toast(t('copied'));
                  } catch { /* ignore */ }
                },
              },
              icon('copy', 12),
              t('copy'),
            ),
            h(
              'button',
              {
                class: `msg-action-btn ${m.feedback === 'up' ? 'active' : ''}`,
                onClick: async () => {
                  m.feedback = 'up';
                  try {
                    await api.submitFeedback({ messageId: m.id, rating: 'up', conversationId: identity.getConversationId() });
                    toast(t('feedbackSent'));
                  } catch { /* ignore */ }
                  renderChatMessagesOnly();
                },
              },
              icon('thumbsUp', 12),
            ),
            h(
              'button',
              {
                class: `msg-action-btn ${m.feedback === 'down' ? 'active' : ''}`,
                onClick: async () => {
                  m.feedback = 'down';
                  try {
                    await api.submitFeedback({ messageId: m.id, rating: 'down', conversationId: identity.getConversationId() });
                    toast(t('feedbackSent'));
                  } catch { /* ignore */ }
                  renderChatMessagesOnly();
                },
              },
              icon('thumbsDown', 12),
            ),
          ),
        );

        chatColumnEl.append(
          h(
            'div',
            { class: 'msg-row agent' },
            h('img', { class: 'msg-avatar', src: './assets/mio-avatar.svg', alt: 'MioAgent' }),
            bubble,
          ),
        );
      }
    }
  }

  // Inline Sandbox Approval Cards
  for (const req of state.pendingSandbox) {
    chatColumnEl.append(
      h(
        'div',
        { class: 'inline-card' },
        h('div', { class: 'inline-card-title' }, icon('shield', 16), req.reason || t('sandboxRequestTitle')),
        h('div', { class: 'inline-card-body', text: req.url || req.host || '' }),
        h(
          'div',
          { class: 'inline-card-actions' },
          h('button', { class: 'btn btn-primary btn-sm', onClick: () => void approveSandboxReq(req.requestId) }, t('approve')),
          h('button', { class: 'btn btn-sm', onClick: () => void denySandboxReq(req.requestId) }, t('deny')),
        ),
      ),
    );
  }

  // Inline Plan Draft Card
  for (const plan of state.pendingPlans) {
    const planArea = h('textarea', { class: 'textarea', value: plan.text });
    chatColumnEl.append(
      h(
        'div',
        { class: 'inline-card' },
        h('div', { class: 'inline-card-title' }, icon('compass', 16), t('planDraftTitle')),
        planArea,
        h(
          'div',
          { class: 'inline-card-actions' },
          h(
            'button',
            {
              class: 'btn btn-primary btn-sm',
              onClick: async () => {
                try {
                  await api.approvePlan(plan.id, planArea.value);
                  state.pendingPlans = [];
                  renderChatMessagesOnly();
                } catch (err) {
                  toast(describeApiError(err), true);
                }
              },
            },
            t('approvePlan'),
          ),
          h(
            'button',
            {
              class: 'btn btn-sm',
              onClick: async () => {
                try {
                  await api.rejectPlan(plan.id);
                  state.pendingPlans = [];
                  renderChatMessagesOnly();
                } catch (err) {
                  toast(describeApiError(err), true);
                }
              },
            },
            t('rejectPlan'),
          ),
        ),
      ),
    );
  }

  // Inline Agent Question Card
  if (state.pendingQuestion) {
    const q = state.pendingQuestion;
    const ansIn = h('input', { class: 'input', placeholder: t('submitAnswer') });
    chatColumnEl.append(
      h(
        'div',
        { class: 'inline-card' },
        h('div', { class: 'inline-card-title' }, icon('chat', 16), t('questionTitle')),
        h('div', { class: 'inline-card-body', text: q.question }),
        h(
          'div',
          { class: 'field-row' },
          ansIn,
          h(
            'button',
            {
              class: 'btn btn-primary btn-sm',
              onClick: async () => {
                const val = ansIn.value.trim();
                if (!val) return;
                try {
                  await api.answerQuestion(q.taskId, q.questionId, val);
                  state.pendingQuestion = null;
                  renderChatMessagesOnly();
                } catch (err) {
                  toast(describeApiError(err), true);
                }
              },
            },
            t('submitAnswer'),
          ),
        ),
      ),
    );
  }

  if (chatStageEl) {
    chatStageEl.scrollTop = chatStageEl.scrollHeight;
  }
}

function renderMainView() {
  if (!viewContainerEl) return;
  viewContainerEl.textContent = '';

  if (state.view !== 'chat') {
    chatStageEl = null;
    chatColumnEl = null;
    browserHostEl = null;
    composerInputEl = null;
    viewContainerEl.append(renderWorkspacePage(state.view, getPageCtx()));
    return;
  }

  browserHostEl = h('div', { style: { padding: '0 24px' } });
  chatColumnEl = h('div', { class: 'chat-column' });
  chatStageEl = h('div', { class: 'chat-stage' }, browserHostEl, chatColumnEl);

  attachmentsEl = h('div', { class: 'composer-attachments' });
  const fileInput = h('input', { type: 'file', style: { display: 'none' } });
  fileInput.addEventListener('change', async () => {
    const file = fileInput.files && fileInput.files[0];
    if (!file) return;
    try {
      const text = await file.text();
      const res = await api.uploadFile({
        filename: file.name,
        contentType: file.type || 'text/plain',
        content: text.slice(0, 200000),
        conversationId: identity.getConversationId(),
      });
      state.attachments.push({ id: res?.id || res?.uploadId || file.name, name: file.name, path: res?.path });
      renderAttachments();
      toast(`${t('uploaded')}: ${file.name}`);
    } catch (err) {
      toast(describeApiError(err), true);
    }
    fileInput.value = '';
  });

  composerInputEl = h('textarea', {
    class: 'composer-input',
    rows: '2',
    placeholder: t('composerPlaceholder'),
    value: state.draftPrompt || '',
  });
  if (state.draftPrompt) {
    composerInputEl.value = state.draftPrompt;
    state.draftPrompt = '';
  }
  composerInputEl.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      const val = composerInputEl.value;
      composerInputEl.value = '';
      void sendPrompt(val);
    }
  });

  planPillEl = h(
    'button',
    {
      class: `tool-pill ${state.planMode ? 'active' : ''}`,
      onClick: () => {
        state.planMode = !state.planMode;
        planPillEl.classList.toggle('active', state.planMode);
      },
    },
    icon('compass', 14),
    t('planMode'),
  );

  modelSelectEl = h('select', { class: 'model-select', 'aria-label': 'Model' });
  const models = state.models.length ? state.models : [{ id: 'default', label: 'DeepSeek-V4.1-Flash' }];
  for (const m of models) {
    const id = typeof m === 'string' ? m : m.id || m.name;
    const label = typeof m === 'string' ? m : m.label || m.name || m.id;
    modelSelectEl.append(h('option', { value: id, text: label }));
  }
  if (state.selectedModel) modelSelectEl.value = state.selectedModel;

  const thinkingCtrlWrap = h('span', { class: 'field-row', style: { gap: '4px' } });
  const renderThinkingCtrl = () => {
    thinkingCtrlWrap.textContent = '';
    const m = state.models.find((x) => (typeof x === 'string' ? x : x.id) === state.selectedModel);
    const cap = m && typeof m === 'object' ? m.thinkingCapability : null;
    if (!cap || cap.mode === 'none') return;
    if (cap.mode === 'always_on') {
      thinkingCtrlWrap.append(h('span', { class: 'tag', text: state.lang === 'en' ? 'Thinking Only' : '僅思考' }));
    } else if (cap.mode === 'toggleable') {
      const btn = h(
        'button',
        {
          class: `tool-pill ${state.thinkingEnabled ? 'active' : ''}`,
          onClick: () => {
            state.thinkingEnabled = !state.thinkingEnabled;
            renderThinkingCtrl();
          },
        },
        icon('memory', 13),
        state.lang === 'en' ? (state.thinkingEnabled ? 'Thinking: On' : 'Thinking: Off') : (state.thinkingEnabled ? '深度思考: 開' : '深度思考: 關'),
      );
      thinkingCtrlWrap.append(btn);
    } else if (cap.mode === 'effort') {
      const sel = h('select', { class: 'model-select', style: { maxWidth: '110px' }, 'aria-label': 'Thinking effort' });
      for (const lv of cap.levels || ['low', 'medium', 'high']) {
        sel.append(h('option', { value: lv, text: lv }));
      }
      sel.value = state.thinkingEffort || cap.defaultEffort || 'medium';
      sel.addEventListener('change', () => { state.thinkingEffort = sel.value; });
      thinkingCtrlWrap.append(sel);
    }
  };
  modelSelectEl.addEventListener('change', () => {
    state.selectedModel = modelSelectEl.value;
    const m = state.models.find((x) => (typeof x === 'string' ? x : x.id) === state.selectedModel);
    const cap = m && typeof m === 'object' ? m.thinkingCapability : null;
    if (cap) {
      if (typeof cap.defaultEnabled === 'boolean') state.thinkingEnabled = cap.defaultEnabled;
      if (cap.defaultEffort) state.thinkingEffort = cap.defaultEffort;
    }
    renderThinkingCtrl();
  });
  renderThinkingCtrl();

  sendBtnEl = h('button', {
    class: 'btn-send',
    onClick: () => {
      if (state.running) {
        void cancelRunningTask();
      } else {
        const val = composerInputEl.value;
        composerInputEl.value = '';
        void sendPrompt(val);
      }
    },
  });
  updateComposerButton();

  const composerWrap = h(
    'div',
    { class: 'composer-wrap' },
    h(
      'div',
      { class: 'composer-box' },
      attachmentsEl,
      composerInputEl,
      h(
        'div',
        { class: 'composer-bar' },
        h(
          'div',
          { class: 'composer-left' },
          fileInput,
          h('button', { class: 'tool-pill', onClick: () => fileInput.click() }, icon('paperclip', 14), t('uploadFile')),
          planPillEl,
          h(
            'button',
            {
              class: 'tool-pill',
              onClick: async () => {
                try {
                  await api.compactConversation({ conversationId: identity.getConversationId() });
                  toast(t('compacted'));
                } catch (err) {
                  toast(describeApiError(err), true);
                }
              },
            },
            icon('layers', 14),
            t('compactBtn'),
          ),
        ),
        h('div', { class: 'composer-right' }, thinkingCtrlWrap, modelSelectEl, sendBtnEl),
      ),
    ),
  );

  viewContainerEl.append(chatStageEl, composerWrap);
  renderAttachments();
  renderBrowserStageOnly();
  renderChatMessagesOnly();
}

function renderInspector() {
  if (!inspectorEl || !inspectorBodyEl) return;
  inspectorEl.classList.toggle('hidden', !state.inspectorOpen);
  if (!state.inspectorOpen) return;

  const tabs = inspectorEl.querySelectorAll('.ins-tab');
  tabs.forEach((btn) => btn.classList.toggle('active', btn.dataset.tab === state.inspectorTab));

  inspectorBodyEl.textContent = '';
  inspectorBodyEl.append(renderInspectorContent(state.inspectorTab, getPageCtx()));
}

function buildShell() {
  appRoot.textContent = '';
  appRoot.classList.toggle('sidebar-collapsed', state.sidebarCollapsed);

  sidebarEl = h('aside', { class: 'sidebar' });

  topbarTitleEl = h('span', { class: 'topbar-title' });
  statusTextEl = h('span');
  statusPillEl = h('span', { class: 'status-pill' }, h('span', { class: 'status-dot' }), statusTextEl);

  themeBtnEl = h('button', { class: 'top-btn', onClick: toggleTheme });
  const paletteBtn = h('button', { class: 'top-btn', onClick: () => openCommandPalette(getPageCtx()) }, icon('command', 14), 'K');
  langBtnEl = h('button', { class: 'top-btn', onClick: cycleLang });
  inspectorBtnEl = h('button', {
    class: 'top-btn',
    onClick: () => {
      state.inspectorOpen = !state.inspectorOpen;
      renderInspector();
      renderTopbar();
    },
  });

  const topbar = h(
    'header',
    { class: 'topbar' },
    h('div', { class: 'topbar-left' }, topbarTitleEl, statusPillEl),
    h('div', { class: 'topbar-right' }, themeBtnEl, paletteBtn, langBtnEl, inspectorBtnEl),
  );

  viewContainerEl = h('main', { class: 'view-container' });

  const tabDefs = [
    { id: 'live', label: () => t('tabLive') },
    { id: 'approvals', label: () => t('tabApprovals') },
    { id: 'docs', label: () => t('tabDocs') },
    { id: 'trace', label: () => t('tabTrace') },
  ];
  inspectorBodyEl = h('div', { class: 'inspector-body' });
  inspectorEl = h(
    'aside',
    { class: 'inspector hidden' },
    h(
      'div',
      { class: 'inspector-head' },
      h('span', { class: 'inspector-title', text: t('inspectorTitle') }),
      h(
        'button',
        {
          class: 'icon-btn',
          onClick: () => {
            state.inspectorOpen = false;
            renderInspector();
            renderTopbar();
          },
        },
        icon('x', 16),
      ),
    ),
    h(
      'div',
      { class: 'inspector-tabs' },
      ...tabDefs.map((td) =>
        h(
          'button',
          {
            class: 'ins-tab',
            'data-tab': td.id,
            text: td.label(),
            onClick: () => {
              state.inspectorTab = td.id;
              renderInspector();
            },
          },
        ),
      ),
    ),
    inspectorBodyEl,
  );

  const mainCol = h(
    'div',
    { class: 'main' },
    topbar,
    h('div', { class: 'workspace-body' }, viewContainerEl, inspectorEl),
  );

  appRoot.append(sidebarEl, mainCol);
}

function renderAll() {
  buildShell();
  renderSidebar();
  renderTopbar();
  renderMainView();
  renderInspector();
}

/* ==========================================================================
   Boot & Global Shortcuts
   ========================================================================== */
async function bootRemoteMeta() {
  const [healthRes, modelsRes, inboxRes] = await Promise.allSettled([
    api.getHealth(),
    api.getModels(),
    api.listInbox({ unreadOnly: true }),
  ]);

  if (healthRes.status === 'fulfilled') {
    state.health = healthRes.value;
    updateTopbarStatus();
  }
  if (modelsRes.status === 'fulfilled') {
    const list = Array.isArray(modelsRes.value?.models)
      ? modelsRes.value.models
      : Array.isArray(modelsRes.value)
        ? modelsRes.value
        : [];
    if (list.length) {
      state.models = list;
      if (!state.selectedModel) {
        const first = list[0];
        state.selectedModel = typeof first === 'string' ? first : first.id || first.name || '';
      }
      if (state.view === 'chat') renderMainView();
    }
  }
  if (inboxRes.status === 'fulfilled') {
    const items = Array.isArray(inboxRes.value?.items) ? inboxRes.value.items : [];
    state.unreadInbox = items.length;
    renderSidebar();
  }
}

document.addEventListener('keydown', (e) => {
  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
    e.preventDefault();
    openCommandPalette(getPageCtx());
  } else if (e.key === 'Escape') {
    closeModal();
  }
});

function applyBackendPreferences(prefs) {
  if (!prefs || typeof prefs !== 'object') return;
  let urlHasLang = false;
  try {
    urlHasLang = Boolean(new URLSearchParams(window.location.search).get('lang'));
  } catch { /* ignore */ }
  let changed = false;
  if (!urlHasLang && prefs.lang && I18N[prefs.lang] && prefs.lang !== state.lang) {
    state.lang = prefs.lang;
    document.documentElement.lang = prefs.lang;
    writeLS(LANG_KEY, prefs.lang);
    changed = true;
  }
  if ((prefs.theme === 'light' || prefs.theme === 'dark') && prefs.theme !== state.theme) {
    state.theme = prefs.theme;
    applyTheme();
    changed = true;
  }
  if (changed) renderAll();
}

async function refreshAuthState(openGateIfUnauthed = false) {
  try {
    const tok = identity.getSessionToken();
    const r = await fetch('/api/auth/me', {
      headers: tok ? { 'X-Session-Token': tok } : {},
    });
    const data = await r.json();
    if (data && data.ok && data.authenticated) {
      state.auth = { authenticated: true, mode: data.mode, userId: data.userId, ipHash: data.ipHash };
      if (data.quota) state.quota = data.quota;
      if (data.userId && data.userId !== identity.getUserId()) identity.switchUser(data.userId);
      if (data.preferences) applyBackendPreferences(data.preferences);
      renderSidebar();
      return true;
    }
    state.auth = { authenticated: false, mode: 'none', userId: null };
    if (openGateIfUnauthed) {
      openAuthGateModal(getPageCtx());
    }
    return false;
  } catch {
    return false;
  }
}

applyTheme();
renderAll();
void bootRemoteMeta();
void connectControlWs();
void refreshAuthState(true);
