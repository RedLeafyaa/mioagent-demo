/* ==========================================================================
   MioAgent — Official Editorial Frontend (Clean-Slate Main Orchestrator)
   Unified Warm Paper (Day) × Softened Nocturne Study (Night)
   100% real backend wiring: REST + Control WS + MirrorSocket + Markdown.
   Zero legacy CSS, zero innerHTML, zero colorful emojis.
   ========================================================================== */

import { createIdentity } from './state/identity.js?v=20261229v107';
import { createApiClient, describeApiError } from './net/api-client.js?v=20261229v107';
import { MirrorSocket } from './net/ws-client.js?v=20261229v107';
import { renderMarkdown } from './utils/markdown.js?v=20261229v107';
import { icon } from './editorial-icons.js?v=20261229v107';
import {
  h,
  renderWorkspacePage,
  renderInspectorContent,
  openSettingsModal,
  openAuthGateModal,
  openCommandPalette,
} from './editorial-pages.js?v=20261229v107';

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
    navInbox: '消息提示',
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
    tabTrace: '執行記錄',
    engineOnline: '服務在線',
    engineOffline: '服務離線',
    engineBusy: '運行中',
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
    composerPlaceholder: '給 MioAgent 發送訊息…（輸入 / 呼叫技能，@ 引用工具或資料）',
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
    connectorsDesc: '連接外部工具與服務，擴展助手能力。',
    connectorName: '連接器名稱',
    connectorUrlPlaceholder: '輸入服務位址（https://...）',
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
    schedulePrompt: '到點後希望助手做什麼…',
    scheduleCronHint: '常用排程：每天 09:00（0 9 * * *）、每週一 09:00（0 9 * * 1）、每小時（0 * * * *）',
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
    engineMode: '運行狀態',
    serviceNormal: '正常',
    serviceOffline: '離線',
    totalTasks: '任務總數',
    totalTokens: 'Token 總量',
    browserReady: '雲端瀏覽器',
    available: '可用',
    unavailable: '暫不可用',
    dailyBreakdown: '每日用量明細',
    tasksUnit: '次任務',
    identityDesc: '自訂助手稱呼、語氣與行為規範。',
    assistantName: '助手名稱',
    soulLabel: '角色與規則',
    exportIdentity: '匯出設定',
    exportMemory: '匯出記憶',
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
    noTraces: '暫無執行記錄',
    traceTitle: '執行過程',
    techDetails: '查看技術詳情',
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
    exportData: '匯出個人資料',
    exported: '已匯出個人資料',
    clearChats: '清空歷史對話',
    clearedChats: '已清空歷史對話',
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
    authSubtitle: '登入帳號可跨裝置同步記憶、目標與自訂連接器；或直接點選下方「遊客體驗」立即開始。',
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
    authGuestTitle: '遊客體驗（立即開始）',
    authGuestSub: '免註冊立即體驗・資料僅儲存在目前裝置',
    authGuestFail: '無法啟動遊客模式',
    authGuestToast: '已進入遊客模式',
    quotaTitle: '額度用量（DeepSeek 等效換算）',
    quotaUnlimited: '正常可用',
    quotaRemaining: '剩餘',
    quotaUsedLabel: '已用等效 DeepSeek Token',
    quotaRawLabel: '原始',
    quotaTasksUnit: '次任務',
    quotaDesc: '查看每小時與每日 Token 用量與額度狀態。',
    accountLoggedIn: '已登入帳號',
    accountLoggedInDesc: '目前為已登入帳號，所有記憶、目標與連接器均已獨立保存。',
    accountGuestTitle: '遊客模式',
    accountGuestDesc: '目前資料僅儲存在此裝置，登入或註冊後可跨裝置同步。',
    guestLabel: '遊客',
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
    navInbox: '消息提示',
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
    tabTrace: '执行记录',
    engineOnline: '已连接',
    engineOffline: '服务离线',
    engineBusy: '运行中',
    heroKickerDay: 'MioAgent · 温润纸感',
    heroKickerNight: 'MioAgent · 柔暮书斋',
    heroTitleDay: '你好，我是 MioAgent。今天想完成什么？',
    heroTitleNight: '夜色正好，一起把想法落到实处。',
    heroSubtitle: '',
    trustNote: '',
    card1Title: '澳门《复仇者联盟5》电影票',
    card1Desc: '',
    card1Prompt: '帮我查询澳门今天或本周《复仇者联盟5》电影票场次与票价',
    card2Title: '香港亲子餐厅推荐',
    card2Desc: '',
    card2Prompt: '帮我找香港评分高、适合家庭的亲子餐厅，列出地点、特色与人均消费',
    card3Title: '纽约万豪圣诞房态',
    card3Desc: '',
    card3Prompt: '帮我查纽约市区万豪酒店今年圣诞节前后的房态与大致价格区间',
    composerPlaceholder: '给 MioAgent 发消息…（输入 / 调用技能，@ 引用工具或资料）',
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
    connectorsDesc: '连接外部工具与服务，扩展助手能力。',
    connectorName: '连接器名称',
    connectorUrlPlaceholder: '输入服务地址（https://...）',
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
    schedulePrompt: '到点后希望助手做什么…',
    scheduleCronHint: '常用定时：每天 09:00（0 9 * * *）、每周一 09:00（0 9 * * 1）、每小时（0 * * * *）',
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
    engineMode: '运行状态',
    serviceNormal: '正常',
    serviceOffline: '离线',
    totalTasks: '任务总数',
    totalTokens: 'Token 总量',
    browserReady: '云端浏览器',
    available: '可用',
    unavailable: '暂不可用',
    dailyBreakdown: '每日用量明细',
    tasksUnit: '次任务',
    identityDesc: '自定义助手称呼、语气与行为规范。',
    assistantName: '助手名称',
    soulLabel: '角色与规则',
    exportIdentity: '导出设定',
    exportMemory: '导出记忆',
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
    noTraces: '暂无执行记录',
    traceTitle: '执行过程',
    techDetails: '查看技术详情',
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
    exportData: '导出个人数据',
    exported: '已导出个人数据',
    clearChats: '清空历史对话',
    clearedChats: '已清空历史对话',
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
    authSubtitle: '登录账号可跨设备同步记忆、目标与自定义连接器；或直接点击下方“游客体验”立即开始。',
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
    authGuestTitle: '游客体验（立即开始）',
    authGuestSub: '免注册立即体验・数据仅保存在当前设备',
    authGuestFail: '无法启动游客模式',
    authGuestToast: '已进入游客模式',
    quotaTitle: '额度用量',
    quotaUnlimited: '正常可用',
    quotaRemaining: '剩余',
    quotaUsedLabel: '已用 Token',
    quotaRawLabel: '原始',
    quotaTasksUnit: '次任务',
    quotaDesc: '查看每小时与每日 Token 用量及剩余额度。',
    accountLoggedIn: '已登录账号',
    accountLoggedInDesc: '当前为已登录账号，所有记忆、目标与连接器均已独立保存。',
    accountGuestTitle: '游客模式',
    accountGuestDesc: '当前数据仅保存在此设备，登录或注册后可跨设备同步。',
    guestLabel: '游客',
    logoutBtn: '退出登录',
    logoutToast: '已退出登录',
    loginOrRegister: '登录 / 注册',
    switchIdentity: '登录 / 注册',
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
    navInbox: 'Notifications',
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
    tabTrace: 'Activity',
    engineOnline: 'Agent Connected',
    engineOffline: 'Offline',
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
    composerPlaceholder: 'Message MioAgent… (type / for skills, @ to reference tools or docs)',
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
    connectorsDesc: 'Connect external tools and services to extend the assistant.',
    connectorName: 'Connector name',
    connectorUrlPlaceholder: 'Service URL (https://...)',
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
    schedulePrompt: 'What should the assistant do on schedule…',
    scheduleCronHint: 'Examples: Daily 09:00 (0 9 * * *), Mon 09:00 (0 9 * * 1), Hourly (0 * * * *)',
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
    engineMode: 'Service Status',
    serviceNormal: 'Healthy',
    serviceOffline: 'Offline',
    totalTasks: 'Total Tasks',
    totalTokens: 'Total Tokens',
    browserReady: 'Cloud Browser',
    available: 'Available',
    unavailable: 'Unavailable',
    dailyBreakdown: 'Daily Breakdown',
    tasksUnit: 'tasks',
    identityDesc: 'Customize assistant name, tone, and behavior.',
    assistantName: 'Assistant Name',
    soulLabel: 'Persona & Rules',
    exportIdentity: 'Export',
    exportMemory: 'Export',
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
    noTraces: 'No execution history yet',
    traceTitle: 'Execution Details',
    techDetails: 'Technical Details',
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
    exportData: 'Export Personal Data',
    exported: 'Personal data exported',
    clearChats: 'Clear Chat History',
    clearedChats: 'Chat history cleared',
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
    authSubtitle: 'Sign in to sync memory, goals, and custom connectors across devices, or try as a guest immediately.',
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
    authGuestTitle: 'Continue as Guest',
    authGuestSub: 'No sign-up needed · Data stays on this device',
    authGuestFail: 'Failed to start guest mode',
    authGuestToast: 'Entered guest mode',
    quotaTitle: 'Usage Quota (DeepSeek-Equivalent)',
    quotaUnlimited: 'Unlimited Testing',
    quotaRemaining: 'Remaining',
    quotaUsedLabel: 'Used DeepSeek-eq Tokens',
    quotaRawLabel: 'Raw',
    quotaTasksUnit: 'tasks',
    quotaDesc: 'Measured against a DeepSeek 1.0× baseline with per-model multipliers; unlimited (100%) during testing.',
    accountLoggedIn: 'Signed in as',
    accountLoggedInDesc: 'Signed-in account with synced memory, goals, and connectors.',
    accountGuestTitle: 'Guest Mode',
    accountGuestDesc: 'Data is saved on this device only. Sign in or register to sync across devices.',
    guestLabel: 'Guest',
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
    if (Array.isArray(parsed) && parsed.length) {
      // Remove any stale empty ghost threads except the main session (last element)
      const main = parsed[parsed.length - 1];
      const others = parsed.slice(0, -1).filter((t) => Array.isArray(t.messages) && t.messages.length > 0);
      return [...others, main];
    }
  } catch {
    /* ignore */
  }
  return [{ id: identity.getConversationId(), title: '', messages: [], updatedAt: Date.now(), isMain: true }];
}

let sidebarThreadScrollTop = 0;
let browserIdleTimer = null;

function applySavedFontScale() {
  const scale = readLS('mio_font_scale', 'normal');
  document.documentElement.dataset.fontScale = scale;
}
applySavedFontScale();

function getSavedInspectorWidth() {
  const n = Number(readLS('mio_inspector_width', '540'));
  if (!Number.isFinite(n)) return 540;
  return Math.max(360, Math.min(820, Math.round(n)));
}

function isPrimaryThread(th) {
  if (!th || !state.threads.length) return false;
  return th.id === state.threads[state.threads.length - 1].id;
}

function humanizeToolAction(raw) {
  const en = state.lang === 'en';
  let s = String(raw || '').trim();
  s = s.replace(/\s*[·•]\s*(?:result|call|start|done|error|ok|end)\b.*$/i, '').trim();
  const map = {
    web_search: en ? 'Web Search' : '网络搜索',
    web_search_public: en ? 'Web Search' : '网络搜索',
    curl_fetch: en ? 'Read Web Page' : '读取网页内容',
    doc_list: en ? 'List Workspace Docs' : '查看工作区文档',
    doc_read: en ? 'Read Document' : '阅读文档',
    doc_edit: en ? 'Edit Document' : '编辑文档',
    doc_create: en ? 'Create Document' : '新建文档',
    doc_delete: en ? 'Delete Document' : '删除文档',
    doc_diff: en ? 'Compare Document' : '对比文档变更',
    memory_list: en ? 'List Long-Term Memory' : '列出长期记忆',
    memory_read: en ? 'Read Long-Term Memory' : '读取长期记忆',
    memory_search: en ? 'Search Long-Term Memory' : '检索长期记忆',
    memory_propose: en ? 'Propose Memory Update' : '提交长期记忆审批',
    file_list: en ? 'Browse User Files' : '浏览个人文件',
    file_read: en ? 'Read User Files' : '读取个人文件',
    file_search: en ? 'Search User Files' : '搜索个人文件',
    file_write_temp: en ? 'Save to Temp Space' : '写入临时工作空间',
    file_save_to_vault: en ? 'Save to Permanent Library' : '归档至长期资料库',
    file_mkdir: en ? 'Create Folder' : '新建文件夹',
    file_delete: en ? 'Delete File' : '删除文件',
    memory_write: en ? 'Propose Memory Update' : '提交长期记忆审批',
    browser_session_open: en ? 'Open Cloud Browser' : '启动云端浏览器',
    browser_navigate: en ? 'Visit Web Page' : '浏览器访问网页',
    browser_extract: en ? 'Read Page Content' : '提取页面信息',
    browser_extract_page: en ? 'Read Page Content' : '提取页面信息',
    browser_click: en ? 'Click Element' : '点击页面元素',
    browser_type: en ? 'Type Text' : '输入文本',
    browser_screenshot: en ? 'Capture Screenshot' : '截取页面画面',
    browser_close: en ? 'Close Browser' : '关闭云端浏览器',
    bash_exec: en ? 'Run script' : '运行脚本',
    sandbox_exec: en ? 'Run script' : '运行脚本',
  };
  const mTool = /^mcp__[^_]+__[^_]+__(.+)$/.exec(s) || /^mcp__[^_]+__(.+)$/.exec(s);
  const core = (mTool ? mTool[1] : s).toLowerCase().replace(/[\s-]+/g, '_');
  if (map[core]) return map[core];
  if (core.startsWith('browser_')) return en ? 'Cloud Browser Action' : '云端浏览器操作';
  if (core.startsWith('doc_')) return en ? 'Workspace Document Action' : '工作区文档操作';
  if (core.startsWith('memory_')) return en ? 'Memory Action' : '长期记忆操作';
  return map[s] || s;
}

function sanitizeChatText(raw) {
  return String(raw || '')
    .replace(/<<<\/?(?:END_)?UNTRUSTED_WEB_CONTENT[^>]*>>>/gi, '')
    .replace(/<\/?untrusted_context[^>]*>/gi, '')
    .replace(/```(?:json)?\s*\{\s*"(?:tool|mcp__|status_code|WEB_PROVIDER_ERROR)"[\s\S]*?```/gi, '')
    .trim();
}

const expandedThinkingBoxes = new Set();
const expandedThinkingNotes = new Set();
const expandedStepDetails = new Set();

function formatStepDetail(raw) {
  const cleaned = sanitizeChatText(raw);
  if (!cleaned) return '';
  if ((cleaned.startsWith('{') && cleaned.endsWith('}')) || (cleaned.startsWith('[') && cleaned.endsWith(']'))) {
    try {
      return JSON.stringify(JSON.parse(cleaned), null, 2);
    } catch { /* keep raw truncated text */ }
  }
  return cleaned;
}

function shortHashId(input) {
  let h = 2166136261;
  const s = String(input || '');
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(16).padStart(8, '0').slice(0, 6);
}

function formatMsgFullTime(ts) {
  if (!ts) return '';
  const d = new Date(ts);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function parseTs(ts) {
  if (typeof ts === 'string' && /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}/.test(ts) && !/[Z+-]\d{0,4}:?\d{0,2}$/.test(ts)) {
    return new Date(ts.replace(' ', 'T') + 'Z');
  }
  return new Date(ts);
}

function formatMsgTime(ts) {
  if (!ts) return '';
  const d = parseTs(ts);
  const pad = (n) => String(n).padStart(2, '0');
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function formatTimeGroupLabel(ts) {
  const d = parseTs(ts);
  const now = new Date();
  const en = state.lang === 'en';
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  const sameDay = d.toDateString() === now.toDateString();
  if (sameDay) return en ? `Today ${hh}:${mm}` : `今天 ${hh}:${mm}`;
  const yest = new Date(now.getTime() - 86400000);
  if (d.toDateString() === yest.toDateString()) return en ? `Yesterday ${hh}:${mm}` : `昨天 ${hh}:${mm}`;
  return `${d.getMonth() + 1}/${d.getDate()} ${hh}:${mm}`;
}

function generateFollowUpSuggestions(msgText) {
  const en = state.lang === 'en';
  const text = String(msgText || '');
  if (!text || text.length < 15) return [];
  if (/浏览器|网页|网站|http|chrome/i.test(text)) {
    return en
      ? ['Summarize key findings in a doc', 'Compare alternative options', 'Check more details on this topic']
      : ['把以上重点整理成一份工作区文档', '帮我进一步对比关键差异', '继续深入查证最新细节'];
  }
  if (/代码|bug|python|javascript|api|接口|报错/i.test(text)) {
    return en
      ? ['Show a step-by-step verification checklist', 'Explain edge cases to watch out for', 'Draft a concise summary for my team']
      : ['给我一份逐步验证清单', '有哪些容易踩坑的边界情况？', '帮我整理成简明结论'];
  }
  return en
    ? ['Go deeper into the key points', 'Turn this into an actionable checklist', 'Give me a shorter executive summary']
    : ['展开讲讲最关键的部分', '帮我整理成可执行清单', '用三句话总结核心结论'];
}

function captureBrowserMilestone(sess, label = '') {
  try {
    if (!browserCanvasEl || browserCanvasEl.dataset.hasFrame !== '1' || !browserCanvasEl.width || !browserCanvasEl.height) return;
    const dataUrl = browserCanvasEl.toDataURL('image/jpeg', 0.65);
    if (!dataUrl || dataUrl.length < 200) return;
    const th = currentThread();
    if (!th) return;
    if (!Array.isArray(th.browserScreenshots)) th.browserScreenshots = [];
    const last = th.browserScreenshots[th.browserScreenshots.length - 1];
    if (last && Date.now() - last.ts < 2500 && last.url === (sess?.url || '')) return;
    th.browserScreenshots.push({
      ts: Date.now(),
      url: sess?.url || '',
      label: label || (sess?.url ? sess.url.replace(/^https?:\/\//, '').slice(0, 32) : 'Snapshot'),
      dataUrl,
    });
    if (th.browserScreenshots.length > 5) {
      th.browserScreenshots = th.browserScreenshots.slice(-5);
    }
    saveThreads();
  } catch { /* ignore canvas taint */ }
}

async function hydrateThreadActivity(convId) {
  if (!convId || !api.getConversationActivity) return;
  try {
    const res = await api.getConversationActivity(convId);
    if (!res || !res.ok) return;
    const rt = getRuntime(convId);
    const th = state.threads.find((x) => x.id === convId);
    if (th && res.title && !th.userRenamed && !th.isPrimary && th.title !== res.title) {
      th.title = res.title;
      saveThreads();
    }
    if (res.activeRun && res.activeRun.status === 'running') {
      const runTs = Number(res.activeRun.updatedAt || res.activeRun.startedAt || 0);
      if (runTs && Date.now() - runTs < 10 * 60 * 1000) {
        rt.running = true;
        rt.phase = res.activeRun.phase || 'running';
        rt.activeTaskId = res.activeRun.taskId || rt.activeTaskId;
        if (Array.isArray(res.steps) && res.steps.length) rt.steps = res.steps;
        if (res.activeRun.thinkingText) rt.thinkingText = res.activeRun.thinkingText;
        if (res.activeRun.partialText) {
          upsertAssistantMessage({ messageId: res.activeRun.taskId, text: res.activeRun.partialText }, convId);
        }
      }
    } else {
      rt.running = false;
      rt.phase = 'idle';
      if (Array.isArray(res.steps) && res.steps.length && (!rt.steps || !rt.steps.length)) {
        rt.steps = res.steps;
      }
    }
    if (th && Array.isArray(res.messages) && res.messages.length) {
      const srvLast = res.messages[res.messages.length - 1];
      if (!th.messages || !th.messages.length) {
        th.messages = res.messages;
        saveThreads();
      } else if (srvLast && srvLast.role === 'agent' && !rt.running) {
        const locLast = th.messages[th.messages.length - 1];
        if (!locLast || locLast.role !== 'agent') {
          th.messages.push(srvLast);
          saveThreads();
        } else {
          const srvText = String(srvLast.text || '');
          const locText = String(locLast.text || '');
          if (srvText && (srvText.length > locText.length || !locText)) {
            locLast.text = srvText;
            if (Array.isArray(srvLast.steps) && srvLast.steps.length) locLast.steps = srvLast.steps;
            saveThreads();
          } else if (Array.isArray(srvLast.steps) && srvLast.steps.length && (!Array.isArray(locLast.steps) || srvLast.steps.length > locLast.steps.length)) {
            locLast.steps = srvLast.steps;
            saveThreads();
          }
        }
      }
    }
    if (convId === state.activeThreadId) {
      renderChatMessagesOnly();
      updateTopbarStatus();
      updateComposerButton();
      renderSidebar();
      if (state.inspectorOpen) renderInspector();
    }
  } catch { /* ignore */ }
}

function normalizeLangTag(raw) {
  const s = String(raw || '').trim().toLowerCase();
  if (!s) return '';
  if (s.startsWith('en')) return 'en';
  if (s.startsWith('zh')) return 'zh-CN';
  return '';
}

function detectInitialLanguage() {
  // 1. Explicit URL parameter ?lang=en|zh-CN
  try {
    const urlLang = normalizeLangTag(new URLSearchParams(window.location.search).get('lang'));
    if (urlLang && I18N[urlLang]) {
      writeLS(LANG_KEY, urlLang);
      return urlLang;
    }
  } catch { /* ignore */ }

  // 2. Saved localStorage preference (migrate legacy zh-TW -> zh-CN)
  const saved = normalizeLangTag(readLS(LANG_KEY, ''));
  if (saved && I18N[saved]) {
    writeLS(LANG_KEY, saved);
    return saved;
  }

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
    if (tz.startsWith('Asia/Shanghai') || tz.startsWith('Asia/Chongqing') || tz.startsWith('Asia/Harbin') || tz.startsWith('Asia/Urumqi') || tz === 'Asia/Taipei' || tz === 'Asia/Hong_Kong' || tz === 'Asia/Macau' || tz === 'Asia/Singapore') {
      writeLS(LANG_KEY, 'zh-CN');
      return 'zh-CN';
    }
  } catch { /* ignore */ }

  // 5. Default fallback
  writeLS(LANG_KEY, 'zh-CN');
  return 'zh-CN';
}

/* ==========================================================================
   Phase 1: Per-Session Runtime State Map (Zero Global Streaming Lock)
   ========================================================================== */
const sessionRuntimeMap = new Map();

function getRuntime(convId) {
  const key = String(convId || (state.pendingNewChat ? state.pendingNewChat.id : state.activeThreadId) || identity.getConversationId() || 'default');
  let rt = sessionRuntimeMap.get(key);
  if (!rt) {
    rt = {
      running: false,
      phase: '',
      activeTaskId: '',
      isWakeupRunning: false,
      thinkingText: '',
      steps: [],
      logs: [],
      pendingSandbox: [],
      pendingApprovals: [],
      pendingPlans: [],
      pendingQuestion: null,
      browserSession: null,
    };
    sessionRuntimeMap.set(key, rt);
  }
  return rt;
}

const state = {
  theme: readLS(THEME_KEY, 'light') === 'dark' ? 'dark' : 'light',
  lang: detectInitialLanguage(),
  sidebarCollapsed: readLS(SIDEBAR_KEY, '0') === '1',
  view: 'chat',
  inspectorOpen: false,
  browserExpanded: false,
  browserZoom: 100,
  inspectorTab: 'live',
  threads: loadThreads(),
  activeThreadId: '',
  models: [],
  personas: [],
  selectedModel: '',
  thinkingEnabled: false,
  thinkingEffort: 'medium',
  planMode: false,
  attachments: [],
  health: null,
  unreadInbox: 0,
  draftPrompt: '',
  searchQuery: '',
  get running() { return getRuntime().running; },
  set running(v) { getRuntime().running = Boolean(v); },
  get phase() { return getRuntime().phase; },
  set phase(v) { getRuntime().phase = v; },
  get activeTaskId() { return getRuntime().activeTaskId; },
  set activeTaskId(v) { getRuntime().activeTaskId = v; },
  get isWakeupRunning() { return Boolean(getRuntime().isWakeupRunning); },
  set isWakeupRunning(v) { getRuntime().isWakeupRunning = Boolean(v); },
  get thinkingText() { return getRuntime().thinkingText; },
  set thinkingText(v) { getRuntime().thinkingText = v; },
  get steps() { return getRuntime().steps; },
  set steps(v) { getRuntime().steps = Array.isArray(v) ? v : []; },
  get logs() { return getRuntime().logs; },
  set logs(v) { getRuntime().logs = Array.isArray(v) ? v : []; },
  get pendingSandbox() { return getRuntime().pendingSandbox; },
  set pendingSandbox(v) { getRuntime().pendingSandbox = Array.isArray(v) ? v : []; },
  get pendingApprovals() { return getRuntime().pendingApprovals; },
  set pendingApprovals(v) { getRuntime().pendingApprovals = Array.isArray(v) ? v : []; },
  get pendingPlans() { return getRuntime().pendingPlans; },
  set pendingPlans(v) { getRuntime().pendingPlans = Array.isArray(v) ? v : []; },
  get pendingQuestion() { return getRuntime().pendingQuestion; },
  set pendingQuestion(v) { getRuntime().pendingQuestion = v || null; },
  get browserSession() { return getRuntime().browserSession; },
  set browserSession(v) { getRuntime().browserSession = v || null; },
  liveTerminalRuns: [],
  _completedTermIds: new Set(),
  _termOnEvent: null,
};

state.activeThreadId = state.threads[0].id;
identity.setConversationId(state.activeThreadId);

function t(key) {
  return (I18N[state.lang] && I18N[state.lang][key]) || I18N['zh-CN'][key] || key;
}

function saveThreads() {
  writeLS(THREADS_KEY, JSON.stringify(state.threads.slice(0, 30)));
}

function getThreadDisplayTitle(th) {
  if (!th) return t('untitledChat');
  const existing = String(th.title || '').trim();
  if (existing) return existing;
  if (!isPrimaryThread(th) && Array.isArray(th.messages) && th.messages.length) {
    const firstUser = th.messages.find((m) => m && m.role === 'user' && String(m.text || '').trim());
    const fallbackMsg = firstUser || th.messages.find((m) => m && String(m.text || '').trim());
    if (fallbackMsg) {
      const derived = String(fallbackMsg.text || '').replace(/\s+/g, ' ').trim().slice(0, 28);
      if (derived) {
        th.title = derived;
        saveThreads();
        return derived;
      }
    }
  }
  return t('untitledChat');
}

function getThreadById(convId) {
  const id = String(convId || state.activeThreadId || '');
  let th = state.threads.find((x) => x.id === id);
  if (!th && id) {
    th = { id, title: '', messages: [], updatedAt: Date.now() };
    state.threads.unshift(th);
  }
  return th || currentThread();
}

function currentThread() {
  if (state.pendingNewChat) return state.pendingNewChat;
  let th = state.threads.find((x) => x.id === state.activeThreadId);
  if (!th) {
    th = { id: identity.getConversationId(), title: '', messages: [], updatedAt: Date.now() };
    state.threads.unshift(th);
    state.activeThreadId = th.id;
  }
  return th;
}

function addLog(text, targetConvId = null) {
  const rt = getRuntime(targetConvId || state.activeThreadId);
  rt.logs.push({ text, ts: Date.now() });
  if (rt.logs.length > 80) rt.logs.shift();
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
  document.dispatchEvent(new CustomEvent('mio-close-popovers'));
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
    { class: `modal-card ${opts && opts.wide ? 'modal-card-wide' : ''}`, onClick: (e) => e.stopPropagation() },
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
let controlSse = null;
let controlWsGen = 0;
let controlReconnectTimer = null;
let controlBackoffMs = 2000;
let lastGlobalEventSeq = 0;
let mirrorSocket = null;
let mirrorFrameTimer = null;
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
  if (controlSse) {
    try { controlSse.close(); } catch { /* ignore */ }
    controlSse = null;
  }
}

async function syncPendingSandbox() {
  const targetConvId = state.activeThreadId || identity.getConversationId();
  try {
    const res = await api.listPendingSandboxRequests(targetConvId);
    const list = Array.isArray(res?.requests) ? res.requests : Array.isArray(res?.items) ? res.items : [];
    getRuntime(targetConvId).pendingSandbox = list;
    if (targetConvId === state.activeThreadId) {
      renderChatMessagesOnly();
      if (state.inspectorOpen && state.inspectorTab === 'approvals') renderInspector();
    }
  } catch {
    /* ignore */
  }
}

/**
 * Phase 1: Single-User Global Multiplexed SSE (/api/events/stream)
 * Carries all sessions' events stamped with conversationId so HTTP/1.1 never hits
 * the 6-connection limit and switching sessions never drops background updates.
 */
async function connectControlWs() {
  if (controlSse && controlSse.readyState !== EventSource.CLOSED) {
    void syncPendingSandbox();
    return;
  }
  closeControlWs();
  const gen = controlWsGen;
  if (typeof EventSource === 'undefined') return;
  const qs = new URLSearchParams();
  if (lastGlobalEventSeq > 0) qs.set('after', String(lastGlobalEventSeq));
  const tok = identity.getSessionToken();
  if (tok) qs.set('sessionToken', tok);
  const ssePath = `/api/events/stream${qs.toString() ? `?${qs.toString()}` : ''}`;
  const es = new EventSource(ssePath, { withCredentials: true });
  controlSse = es;
  es.addEventListener('open', () => {
    if (gen !== controlWsGen) return;
    controlBackoffMs = 2000;
    void syncPendingSandbox();
  });
  es.addEventListener('message', (ev) => {
    if (gen !== controlWsGen || typeof ev.data !== 'string') return;
    if (ev.lastEventId) {
      const parsedId = Number(ev.lastEventId);
      if (Number.isFinite(parsedId) && parsedId > lastGlobalEventSeq) lastGlobalEventSeq = parsedId;
    }
    let msg;
    try { msg = JSON.parse(ev.data); } catch { return; }
    if (!msg || typeof msg.type !== 'string') return;
    if (typeof msg.seq === 'number' && msg.seq > lastGlobalEventSeq) lastGlobalEventSeq = msg.seq;
    if (msg.type === 'hello') return;
    handleServerEvent(msg);
  });
  es.addEventListener('error', () => {
    if (gen !== controlWsGen) return;
    try { es.close(); } catch { /* ignore */ }
    controlSse = null;
    const delay = controlBackoffMs;
    controlBackoffMs = Math.min(15000, Math.round(controlBackoffMs * 1.5));
    controlReconnectTimer = setTimeout(() => void connectControlWs(), delay);
  });
}

let lastBrowserFrameBlob = null;
let lastBrowserFrameSessionId = '';

function drawBrowserJpeg(blob, sessionId = '') {
  if (!blob) return;
  const sid = sessionId || state.browserSession?.sessionId || '';
  lastBrowserFrameBlob = blob;
  lastBrowserFrameSessionId = sid;
  if (!browserCanvasEl) return;
  createImageBitmap(blob)
    .then((bmp) => {
      if (!browserCanvasEl) { bmp.close(); return; }
      browserCanvasEl.width = bmp.width;
      browserCanvasEl.height = bmp.height;
      const ctx2d = browserCanvasEl.getContext('2d');
      if (ctx2d) {
        ctx2d.fillStyle = '#ffffff';
        ctx2d.fillRect(0, 0, bmp.width, bmp.height);
        ctx2d.drawImage(bmp, 0, 0);
        browserCanvasEl.dataset.hasFrame = '1';
      }
      bmp.close();
      const ph = browserCanvasEl.parentElement?.querySelector('.browser-placeholder');
      if (ph) ph.style.display = 'none';
    })
    .catch(() => { /* ignore */ });
}

let browserTabsBarEl = null;
let browserUrlInputEl = null;
let browserOwnerBtnEl = null;
let browserStageExpanded = false;
let browserStateTick = 0;

function syncBrowserChromeOnly() {
  const sess = state.browserSession;
  if (!sess) return;
  if (browserUrlInputEl && document.activeElement !== browserUrlInputEl) {
    browserUrlInputEl.value = sess.url || '';
  }
  if (browserOwnerBtnEl) {
    browserOwnerBtnEl.textContent = '';
    browserOwnerBtnEl.append(icon('hand', 13), sess.owner === 'human' ? t('handBack') : t('takeControl'));
  }
  if (browserCanvasEl) {
    browserCanvasEl.classList.toggle('interactive', sess.owner === 'human');
  }
  if (vncRfbInstance && vncRfbSessionId === sess.sessionId) {
    vncRfbInstance.viewOnly = sess.owner !== 'human';
    if (sess.owner === 'human') {
      try { vncRfbInstance.focus(); } catch { /* ignore */ }
    }
  }
  if (browserTabsBarEl) {
    browserTabsBarEl.textContent = '';
    const tabs = Array.isArray(sess.tabs) && sess.tabs.length
      ? sess.tabs
      : [{ targetId: sess.activeTargetId || 'default', title: sess.url || 'New Tab', url: sess.url || 'about:blank', active: true }];
    for (const tab of tabs) {
      const tid = tab.targetId || tab.id;
      const rawTitle = (tab.title || '').trim() || (tab.url && tab.url !== 'about:blank' ? tab.url.replace(/^https?:\/\//, '') : (state.lang === 'en' ? 'New Tab' : '新标签页'));
      browserTabsBarEl.append(
        h(
          'div',
          {
            class: `browser-tab ${tab.active ? 'active' : ''}`,
            title: tab.url || rawTitle,
            onClick: async () => {
              if (!tid || tab.active) return;
              try {
                const res = await api.activateTab(sess.sessionId, tid, sess.token);
                if (res?.url) sess.url = res.url;
                if (res?.activeTargetId) sess.activeTargetId = res.activeTargetId;
                if (Array.isArray(res?.tabs)) sess.tabs = res.tabs;
                syncBrowserChromeOnly();
              } catch (err) {
                toast(describeApiError(err), true);
              }
            },
          },
          h('span', { class: 'browser-tab-title', text: rawTitle }),
          tid && tid !== 'default'
            ? h(
                'button',
                {
                  class: 'browser-tab-close',
                  type: 'button',
                  'aria-label': 'Close tab',
                  onClick: async (e) => {
                    e.stopPropagation();
                    try {
                      const res = await api.closeTab(sess.sessionId, tid, sess.token);
                      if (res?.url) sess.url = res.url;
                      if (res?.activeTargetId) sess.activeTargetId = res.activeTargetId;
                      if (Array.isArray(res?.tabs)) sess.tabs = res.tabs;
                      syncBrowserChromeOnly();
                    } catch (err) {
                      toast(describeApiError(err), true);
                    }
                  },
                },
                icon('x', 11),
              )
            : null,
        ),
      );
    }
    browserTabsBarEl.append(
      h(
        'button',
        {
          class: 'browser-tab-add',
          type: 'button',
          title: state.lang === 'en' ? 'New tab' : '新建标签页',
          onClick: async () => {
            try {
              const res = await api.createTab(sess.sessionId, 'about:blank', sess.token);
              if (res?.url) sess.url = res.url;
              if (res?.activeTargetId) sess.activeTargetId = res.activeTargetId;
              if (Array.isArray(res?.tabs)) sess.tabs = res.tabs;
              syncBrowserChromeOnly();
              if (browserUrlInputEl) {
                browserUrlInputEl.focus();
                browserUrlInputEl.select();
              }
            } catch (err) {
              toast(describeApiError(err), true);
            }
          },
        },
        icon('plus', 13),
      ),
    );
  }
}

function sendBrowserInput(sess, payload) {
  if (!sess || sess.owner !== 'human') return;
  if (mirrorSocket && mirrorSocket.readyState === WebSocket.OPEN) {
    try { mirrorSocket.send(payload); return; } catch { /* fall through */ }
  }
  void api.sendInput(sess.sessionId, payload, sess.token).catch(() => {});
}

function mapCanvasPoint(canvas, clientX, clientY, sess) {
  const rect = canvas.getBoundingClientRect();
  const natW = canvas.width || sess.width || 1280;
  const natH = canvas.height || sess.height || 800;
  const scale = Math.min(rect.width / natW, rect.height / natH);
  const drawW = natW * scale;
  const drawH = natH * scale;
  const offsetX = (rect.width - drawW) / 2;
  const offsetY = (rect.height - drawH) / 2;
  const relX = (clientX - rect.left - offsetX) / (drawW || 1);
  const relY = (clientY - rect.top - offsetY) / (drawH || 1);
  return {
    x: Math.max(0, Math.min(sess.width || natW, relX * (sess.width || natW))),
    y: Math.max(0, Math.min(sess.height || natH, relY * (sess.height || natH))),
  };
}

function startMirrorHttpFallback(session) {
  if (mirrorFrameTimer) { clearInterval(mirrorFrameTimer); mirrorFrameTimer = null; }
  if (!session || !session.sessionId || !session.token) return;
  browserStateTick = 0;
  const pullFrame = async () => {
    if (!state.browserSession || state.browserSession.sessionId !== session.sessionId) {
      if (mirrorFrameTimer) { clearInterval(mirrorFrameTimer); mirrorFrameTimer = null; }
      return;
    }
    try {
      const resp = await fetch(`/api/mirror/sessions/${encodeURIComponent(session.sessionId)}/frame?token=${encodeURIComponent(session.token)}&t=${Date.now()}`);
      if (resp.status === 404) {
        handleBrowserReclaimed(session.sessionId);
        return;
      }
      if (resp.status === 200) {
        const blob = await resp.blob();
        if (blob && blob.size > 0) drawBrowserJpeg(blob);
      }
    } catch { /* ignore */ }
    browserStateTick += 1;
    if (browserStateTick % 2 === 1) {
      try {
        const st = await api.getSessionState(session.sessionId, session.token);
        if (st && st.running === false) {
          handleBrowserReclaimed(session.sessionId);
          return;
        }
        if (st?.ok && state.browserSession && state.browserSession.sessionId === session.sessionId) {
          if (st.url) state.browserSession.url = st.url;
          if (st.vncWsPath) state.browserSession.vncWsPath = st.vncWsPath;
          if (st.streamMode) state.browserSession.streamMode = st.streamMode;
          if (st.owner) state.browserSession.owner = st.owner;
          if (st.activeTargetId) state.browserSession.activeTargetId = st.activeTargetId;
          if (st.width) state.browserSession.width = st.width;
          if (st.height) state.browserSession.height = st.height;
          if (Array.isArray(st.tabs)) state.browserSession.tabs = st.tabs;
          if (Array.isArray(st.milestoneFrames) && st.milestoneFrames.length) {
            const th = currentThread();
            if (th) {
              th.browserScreenshots = st.milestoneFrames.slice(-5).map((mf) => ({
                ts: mf.ts || Date.now(),
                url: mf.url || st.url || '',
                label: mf.label || mf.title || (mf.url ? String(mf.url).replace(/^https?:\/\//, '').slice(0, 32) : 'Snapshot'),
                dataUrl: mf.dataUrl,
              })).filter((x) => x.dataUrl);
              saveThreads();
            }
          }
          syncBrowserChromeOnly();
        }
      } catch (err) {
        if (err?.status === 404 || /SESSION_NOT_FOUND/i.test(String(err?.message || ''))) {
          handleBrowserReclaimed(session.sessionId);
          return;
        }
      }
    }
  };
  void pullFrame();
  mirrorFrameTimer = setInterval(() => void pullFrame(), 900);
}

let controlPreferSse = false;
let composerPersonaEl = null;

function handleBrowserReclaimed(sessionId) {
  if (!state.browserSession || (sessionId && state.browserSession.sessionId !== sessionId)) return;
  const en = state.lang === 'en';
  const th = currentThread();
  state.browserSession = null;
  state.browserExpanded = false;
  if (browserIdleTimer) {
    clearTimeout(browserIdleTimer);
    browserIdleTimer = null;
  }
  detachMirrorSocket();
  closeRemoteBrowserModalDom();
  if (th) {
    th.browserReclaimed = true;
    th.browserBannerDismissed = false;
    saveThreads();
  }
  toast(en ? 'Cloud browser session was reclaimed.' : '云端浏览器会话已自动回收');
  renderBrowserStageOnly();
  renderInspector();
  renderTopbar();
}

function attachMirrorSocket(session) {
  detachMirrorSocket();
  if (!session || !session.sessionId || !session.token) return;
  if (session.streamMode === 'vnc' || session.vncWsPath) return;
  if (controlPreferSse) {
    startMirrorHttpFallback(session);
    return;
  }
  mirrorSocket = new MirrorSocket({
    sessionId: session.sessionId,
    token: session.token,
    wsPath: session.wsPath,
  });
  let gotWsFrame = false;
  mirrorSocket.on('frame', ({ jpeg }) => {
    gotWsFrame = true;
    if (!jpeg) return;
    drawBrowserJpeg(new Blob([jpeg], { type: 'image/jpeg' }));
  });
  mirrorSocket.on('json', (msg) => {
    if (msg.type === 'status') {
      if (state.browserSession) {
        if (msg.url) state.browserSession.url = msg.url;
        if (msg.owner) state.browserSession.owner = msg.owner;
        if (msg.activeTargetId) state.browserSession.activeTargetId = msg.activeTargetId;
        if (Array.isArray(msg.tabs)) state.browserSession.tabs = msg.tabs;
        syncSessionStreamState(state.browserSession, msg);
        syncSessionStreamState(state.browserSession, msg);
        syncBrowserChromeOnly();
      }
    } else if (msg.type === 'hello') {
      if (state.browserSession) {
        if (msg.url) state.browserSession.url = msg.url;
        if (msg.owner) state.browserSession.owner = msg.owner;
        if (msg.activeTargetId) state.browserSession.activeTargetId = msg.activeTargetId;
        if (Array.isArray(msg.tabs)) state.browserSession.tabs = msg.tabs;
        syncBrowserChromeOnly();
      }
    } else {
      handleServerEvent(msg);
    }
  });
  mirrorSocket.on('close', () => {
    if (!gotWsFrame && state.browserSession && state.browserSession.sessionId === session.sessionId) {
      startMirrorHttpFallback(session);
    }
  });
  try {
    mirrorSocket.connect();
  } catch {
    startMirrorHttpFallback(session);
  }
}

let vncRfbInstance = null;
let vncRfbSessionId = '';
let vncRfbHostEl = null;
let vncRfbClassPromise = null;
let vncX11PollTimer = null;

function loadNoVncRfb() {
  if (!vncRfbClassPromise) {
    vncRfbClassPromise = import('/js/novnc/core/rfb.js?v=20261224v49').then((m) => m.default || m);
  }
  return vncRfbClassPromise;
}

function disconnectVncRfb() {
  if (vncX11PollTimer) {
    clearTimeout(vncX11PollTimer);
    vncX11PollTimer = null;
  }
  if (vncRfbInstance) {
    try { vncRfbInstance.disconnect(); } catch { /* ignore */ }
    vncRfbInstance = null;
  }
  vncRfbSessionId = '';
  if (vncRfbHostEl) {
    vncRfbHostEl.textContent = '';
    vncRfbHostEl = null;
  }
}

function getDefaultStreamProfile(mode = 'human') {
  return mode === 'human'
    ? { quality: 7, compression: 2, fps: 15 }
    : { quality: 5, compression: 6, fps: 5 };
}

function getActiveStreamSettings(sess) {
  if (!sess) return getDefaultStreamProfile('agent');
  const isHuman = sess.owner === 'human';
  const fallback = isHuman
    ? (sess.streamDefaults?.human || getDefaultStreamProfile('human'))
    : (sess.streamDefaults?.agent || getDefaultStreamProfile('agent'));
  const src = isHuman
    ? (sess.humanStreamSettings || sess.streamSettings || fallback)
    : (sess.streamSettings || fallback);
  return {
    quality: Math.max(0, Math.min(9, Number.isFinite(Number(src?.quality)) ? Math.round(Number(src.quality)) : fallback.quality)),
    compression: Math.max(0, Math.min(9, Number.isFinite(Number(src?.compression)) ? Math.round(Number(src.compression)) : fallback.compression)),
    fps: Math.max(1, Math.min(30, Number.isFinite(Number(src?.fps)) ? Math.round(Number(src.fps)) : fallback.fps)),
  };
}

function applyStreamSettingsToTransport(sess) {
  if (!sess) return;
  const active = getActiveStreamSettings(sess);
  if (vncRfbInstance) {
    try {
      vncRfbInstance.qualityLevel = active.quality;
      vncRfbInstance.compressionLevel = active.compression;
    } catch { /* ignore */ }
  }
}

function syncSessionStreamState(sess, payload) {
  if (!sess || !payload || typeof payload !== 'object') return;
  if (payload.streamSettings && typeof payload.streamSettings === 'object') {
    sess.streamSettings = { ...payload.streamSettings };
  }
  if (payload.humanStreamSettings && typeof payload.humanStreamSettings === 'object') {
    sess.humanStreamSettings = { ...payload.humanStreamSettings };
  }
  if (typeof payload.humanStreamIsDefault === 'boolean') {
    sess.humanStreamIsDefault = payload.humanStreamIsDefault;
  }
  if (payload.streamDefaults && typeof payload.streamDefaults === 'object') {
    sess.streamDefaults = {
      agent: { ...(payload.streamDefaults.agent || getDefaultStreamProfile('agent')) },
      human: { ...(payload.streamDefaults.human || getDefaultStreamProfile('human')) },
    };
  }
  applyStreamSettingsToTransport(sess);
}

function buildHumanStreamControls(sess, { inModal = false } = {}) {
  if (!sess || sess.owner !== 'human') return null;
  const en = state.lang === 'en';
  const humanDefaults = sess.streamDefaults?.human || getDefaultStreamProfile('human');
  const cur = getActiveStreamSettings(sess);
  const isDefault = typeof sess.humanStreamIsDefault === 'boolean'
    ? sess.humanStreamIsDefault
    : (cur.quality === humanDefaults.quality && cur.compression === humanDefaults.compression && cur.fps === humanDefaults.fps);

  let syncTimer = null;
  const pushSettings = (patch, immediate = false) => {
    const next = {
      ...getActiveStreamSettings(sess),
      ...patch,
    };
    sess.humanStreamSettings = next;
    sess.streamSettings = next;
    sess.humanStreamIsDefault = (
      next.quality === humanDefaults.quality &&
      next.compression === humanDefaults.compression &&
      next.fps === humanDefaults.fps
    );
    applyStreamSettingsToTransport(sess);
    resetBtn.disabled = sess.humanStreamIsDefault;
    const sendNow = async () => {
      try {
        if (api.setBrowserStreamSettings) {
          const res = await api.setBrowserStreamSettings(sess.sessionId, next, sess.token);
          syncSessionStreamState(sess, res);
          resetBtn.disabled = Boolean(sess.humanStreamIsDefault);
        }
      } catch { /* ignore */ }
    };
    if (syncTimer) clearTimeout(syncTimer);
    if (immediate) {
      void sendNow();
    } else {
      syncTimer = setTimeout(() => { void sendNow(); }, 180);
    }
  };

  const makeSlider = (labelText, key, min, max, value, suffix = '') => {
    const valEl = h('span', { class: 'human-stream-val', text: `${value}${suffix}` });
    const input = h('input', {
      class: 'human-stream-slider',
      type: 'range',
      min: String(min),
      max: String(max),
      step: '1',
      value: String(value),
      'aria-label': labelText,
      onInput: (e) => {
        const v = Number(e.target.value);
        valEl.textContent = `${v}${suffix}`;
        pushSettings({ [key]: v }, false);
      },
      onChange: (e) => {
        const v = Number(e.target.value);
        valEl.textContent = `${v}${suffix}`;
        pushSettings({ [key]: v }, true);
      },
    });
    return {
      el: h('label', { class: 'human-stream-item' }, h('span', { class: 'human-stream-label', text: labelText }), input, valEl),
      input,
      valEl,
      suffix,
    };
  };

  const qCtrl = makeSlider(en ? 'Quality' : '画质', 'quality', 0, 9, cur.quality);
  const cCtrl = makeSlider(en ? 'Compress' : '压缩率', 'compression', 0, 9, cur.compression);
  const fCtrl = makeSlider(en ? 'FPS' : '帧数', 'fps', 1, 30, cur.fps, 'fps');

  const resetBtn = h(
    'button',
    {
      class: 'btn btn-sm human-stream-reset',
      type: 'button',
      disabled: isDefault,
      title: en
        ? `Reset to L2 human default (Q:${humanDefaults.quality}, C:${humanDefaults.compression}, ${humanDefaults.fps}fps)`
        : `恢复后端 L2 人工默认（画质:${humanDefaults.quality} 压缩率:${humanDefaults.compression} 帧数:${humanDefaults.fps}fps）`,
      onClick: async () => {
        try {
          if (api.setBrowserStreamSettings) {
            const res = await api.setBrowserStreamSettings(sess.sessionId, { resetDefault: true }, sess.token);
            syncSessionStreamState(sess, res);
          } else {
            sess.humanStreamSettings = { ...humanDefaults };
            sess.streamSettings = { ...humanDefaults };
            sess.humanStreamIsDefault = true;
            applyStreamSettingsToTransport(sess);
          }
          const latest = getActiveStreamSettings(sess);
          qCtrl.input.value = String(latest.quality);
          qCtrl.valEl.textContent = `${latest.quality}`;
          cCtrl.input.value = String(latest.compression);
          cCtrl.valEl.textContent = `${latest.compression}`;
          fCtrl.input.value = String(latest.fps);
          fCtrl.valEl.textContent = `${latest.fps}fps`;
          resetBtn.disabled = true;
          toast(en ? 'Reset to default stream settings' : '已恢复人工默认画质/压缩率/帧数');
        } catch (err) {
          toast(describeApiError(err), true);
        }
      },
    },
    en ? 'Default' : '默认',
  );

  return h(
    'div',
    { class: `human-stream-bar ${inModal ? 'in-modal' : 'in-sidebar'}` },
    qCtrl.el,
    cCtrl.el,
    fCtrl.el,
    resetBtn,
  );
}

function startX11HttpFallback(host, loading, sess) {
  if (vncRfbSessionId !== sess.sessionId || vncRfbHostEl !== host) return;
  if (vncX11PollTimer) {
    clearTimeout(vncX11PollTimer);
    vncX11PollTimer = null;
  }
  host.textContent = '';
  const img = h('img', {
    class: 'vnc-x11-img',
    alt: 'Remote Chrome',
    tabindex: '0',
    draggable: 'false',
  });
  host.append(img);

  let stopped = false;
  let inFlight = false;
  const fetchNextFrame = () => {
    if (stopped || inFlight || vncRfbSessionId !== sess.sessionId || vncRfbHostEl !== host) return;
    inFlight = true;
    const url = `/api/mirror/sessions/${encodeURIComponent(sess.sessionId)}/x11-frame?token=${encodeURIComponent(sess.token)}&t=${Date.now()}`;
    const next = new Image();
    next.onload = () => {
      inFlight = false;
      if (stopped || vncRfbSessionId !== sess.sessionId || vncRfbHostEl !== host) return;
      img.src = next.src;
      loading.remove();
      const activeStream = getActiveStreamSettings(state.browserSession || sess);
      const pollDelay = Math.max(33, Math.round(1000 / Math.max(1, activeStream.fps || 5)));
      vncX11PollTimer = setTimeout(fetchNextFrame, pollDelay);
    };
    next.onerror = async () => {
      inFlight = false;
      if (stopped || vncRfbSessionId !== sess.sessionId || vncRfbHostEl !== host) return;
      try {
        const probe = await fetch(`/api/mirror/sessions/${encodeURIComponent(sess.sessionId)}/x11-frame?token=${encodeURIComponent(sess.token)}&t=${Date.now()}`, { method: 'GET' });
        if (probe.status === 404) {
          stopped = true;
          handleBrowserReclaimed(sess.sessionId);
          return;
        }
      } catch { /* ignore */ }
      vncX11PollTimer = setTimeout(fetchNextFrame, 900);
    };
    next.src = url;
  };

  const mapCoords = (ev) => {
    const rect = img.getBoundingClientRect();
    const nw = img.naturalWidth || sess.width || 1280;
    const nh = img.naturalHeight || sess.height || 800;
    if (!rect.width || !rect.height) return { x: 0, y: 0 };
    const imgRatio = nw / nh;
    const boxRatio = rect.width / rect.height;
    let renderW = rect.width;
    let renderH = rect.height;
    let offsetX = 0;
    let offsetY = 0;
    if (boxRatio > imgRatio) {
      renderW = rect.height * imgRatio;
      offsetX = (rect.width - renderW) / 2;
    } else {
      renderH = rect.width / imgRatio;
      offsetY = (rect.height - renderH) / 2;
    }
    const rx = (ev.clientX - rect.left - offsetX) / renderW;
    const ry = (ev.clientY - rect.top - offsetY) / renderH;
    return {
      x: Math.max(0, Math.min(nw - 1, Math.round(rx * nw))),
      y: Math.max(0, Math.min(nh - 1, Math.round(ry * nh))),
    };
  };

  const sendInput = async (payload) => {
    if (state.browserSession?.owner !== 'human') return;
    try {
      await fetch(`/api/mirror/sessions/${encodeURIComponent(sess.sessionId)}/x11-input?token=${encodeURIComponent(sess.token)}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      if (vncX11PollTimer) clearTimeout(vncX11PollTimer);
      vncX11PollTimer = setTimeout(fetchNextFrame, 120);
    } catch { /* ignore */ }
  };

  img.addEventListener('click', (ev) => {
    if (state.browserSession?.owner !== 'human') return;
    ev.preventDefault();
    img.focus();
    const { x, y } = mapCoords(ev);
    void sendInput({ type: 'click', x, y, button: 1 });
  });
  img.addEventListener('dblclick', (ev) => {
    if (state.browserSession?.owner !== 'human') return;
    ev.preventDefault();
    const { x, y } = mapCoords(ev);
    void sendInput({ type: 'dblclick', x, y, button: 1 });
  });
  img.addEventListener('wheel', (ev) => {
    if (state.browserSession?.owner !== 'human') return;
    ev.preventDefault();
    const { x, y } = mapCoords(ev);
    void sendInput({ type: 'wheel', x, y, deltaY: ev.deltaY });
  }, { passive: false });
  img.addEventListener('keydown', (ev) => {
    if (state.browserSession?.owner !== 'human') return;
    if (['Shift', 'Control', 'Alt', 'Meta'].includes(ev.key)) return;
    ev.preventDefault();
    void sendInput({
      type: 'key',
      key: ev.key,
      ctrlKey: ev.ctrlKey,
      metaKey: ev.metaKey,
      altKey: ev.altKey,
      shiftKey: ev.shiftKey,
    });
  });

  fetchNextFrame();
}

function mountVncViewport(container, sess) {
  if (!sess || !sess.vncWsPath || !sess.token) return;
  const isHuman = sess.owner === 'human';
  // Reuse active or connecting RFB host if same session (survives rapid SSE renderAll calls)
  if (vncRfbSessionId === sess.sessionId && vncRfbHostEl) {
    if (vncRfbInstance) {
      vncRfbInstance.viewOnly = !isHuman;
      applyStreamSettingsToTransport(sess);
    }
    if (vncRfbHostEl.parentNode !== container) {
      container.append(vncRfbHostEl);
    }
    if (isHuman) {
      if (vncRfbInstance) {
        try { vncRfbInstance.focus(); } catch { /* ignore */ }
      } else {
        const x11Img = vncRfbHostEl.querySelector('.vnc-x11-img');
        if (x11Img) try { x11Img.focus(); } catch { /* ignore */ }
      }
    }
    return;
  }
  disconnectVncRfb();
  const host = h('div', { class: 'vnc-screen-host' });
  const loading = h('div', { class: 'vnc-loading-overlay', text: state.lang === 'en' ? 'Connecting to live Chrome window…' : '正在连接云端真实 Chrome 窗口…' });
  host.append(loading);
  container.append(host);
  vncRfbHostEl = host;
  vncRfbSessionId = sess.sessionId;

  const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  const wsUrl = `${proto}//${window.location.host}${sess.vncWsPath}?token=${encodeURIComponent(sess.token)}`;
  let everConnected = false;
  let fellBack = false;
  const triggerFallback = () => {
    if (fellBack || vncRfbSessionId !== sess.sessionId || vncRfbHostEl !== host) return;
    fellBack = true;
    if (vncRfbInstance) {
      try { vncRfbInstance.disconnect(); } catch { /* ignore */ }
      vncRfbInstance = null;
    }
    startX11HttpFallback(host, loading, sess);
  };

  void loadNoVncRfb().then((RFB) => {
    if (vncRfbSessionId !== sess.sessionId || vncRfbHostEl !== host) return;
    const rfb = new RFB(host, wsUrl);
    rfb.scaleViewport = true;
    rfb.resizeSession = false;
    rfb.clipViewport = false;
    rfb.viewOnly = (state.browserSession?.owner !== 'human');
    rfb.background = '#f5f5f5';
    const initStream = getActiveStreamSettings(state.browserSession || sess);
    try {
      rfb.qualityLevel = initStream.quality;
      rfb.compressionLevel = initStream.compression;
    } catch { /* ignore */ }
    const connectWatchdog = setTimeout(() => {
      if (!everConnected) triggerFallback();
    }, 3200);
    rfb.addEventListener('connect', () => {
      everConnected = true;
      clearTimeout(connectWatchdog);
      loading.remove();
      applyStreamSettingsToTransport(state.browserSession || sess);
      if (state.browserSession?.owner === 'human') {
        try { rfb.focus(); } catch { /* ignore */ }
      }
    });
    rfb.addEventListener('disconnect', (ev) => {
      clearTimeout(connectWatchdog);
      if (vncRfbInstance === rfb) vncRfbInstance = null;
      if (!everConnected) {
        triggerFallback();
        return;
      }
      if (!ev?.detail?.clean && host.isConnected) {
        triggerFallback();
      }
    });
    vncRfbInstance = rfb;
  }).catch(() => {
    triggerFallback();
  });
}

function detachMirrorSocket() {
  if (!state.browserSession || state.browserSession.sessionId !== vncRfbSessionId) {
    disconnectVncRfb();
  }
  if (mirrorFrameTimer) {
    clearInterval(mirrorFrameTimer);
    mirrorFrameTimer = null;
  }
  if (mirrorSocket) {
    try { mirrorSocket.close(); } catch { /* ignore */ }
    mirrorSocket = null;
  }
}

/* ==========================================================================
   Server Event Handler (Streaming Markdown, Steps, Thinking, Approvals, Sandbox)
   ========================================================================== */
function upsertAssistantMessage({ messageId, taskId = '', delta, text, suggestions, usage, wakeup = false, isError = false, artifacts = null }, targetConvId = null) {
  const convId = String(targetConvId || state.activeThreadId || identity.getConversationId());
  const th = getThreadById(convId);
  const rt = getRuntime(convId);
  const id = messageId || `agent-${taskId || rt.activeTaskId || Date.now()}`;
  let msg = th.messages.find((m) => m.id === id);
  if (!msg) {
    msg = {
      id,
      taskId: taskId || rt.activeTaskId || '',
      role: 'agent',
      wakeup: Boolean(wakeup),
      isError: Boolean(isError),
      text: '',
      thinking: wakeup ? '' : (rt.thinkingText || ''),
      steps: wakeup ? [] : rt.steps.slice(),
      suggestions: [],
      artifacts: Array.isArray(artifacts) ? artifacts : [],
      ts: Date.now(),
    };
    th.messages.push(msg);
  }
  if (taskId && !msg.taskId) msg.taskId = taskId;
  if (delta) msg.text += String(delta);
  if (text) msg.text = String(text);
  if (isError) msg.isError = true;
  if (wakeup) {
    msg.wakeup = true;
    msg.steps = [];
    msg.thinking = '';
  } else {
    if (rt.thinkingText) msg.thinking = rt.thinkingText;
    if (rt.steps.length) msg.steps = rt.steps.slice();
  }
  if (Array.isArray(suggestions) && suggestions.length) msg.suggestions = suggestions;
  if (Array.isArray(artifacts) && artifacts.length) msg.artifacts = artifacts;
  if (usage) msg.usage = usage;
  th.updatedAt = Date.now();
  saveThreads();
  if (convId === state.activeThreadId) renderChatMessagesOnly();
}

function handleServerEvent(msg) {
  const convId = String(msg.conversationId || msg.sessionId || state.activeThreadId || identity.getConversationId());
  const rt = getRuntime(convId);
  const isActive = convId === state.activeThreadId;
  switch (msg.type) {
    case 'task.started': {
      rt.activeTaskId = msg.taskId || rt.activeTaskId;
      rt.running = true;
      rt.phase = 'running';
      rt.isWakeupRunning = Boolean(msg.isWakeup);
      rt.thinkingText = '';
      rt.steps = [];
      if (isActive) {
        updateTopbarStatus();
        updateComposerButton();
      }
      break;
    }
    case 'chat.delta': {
      if (msg.delta) {
        upsertAssistantMessage({ messageId: msg.messageId || msg.id, taskId: msg.taskId || '', delta: msg.delta }, convId);
      }
      break;
    }
    case 'chat.message': {
      const role = msg.role === 'user' ? 'user' : 'agent';
      if (role === 'agent') {
        if (rt.retryInfo) {
          rt.retryInfo = null;
          if (isActive) updateTopbarStatus();
        }
        const isDelta = msg.stream === 'delta';
        upsertAssistantMessage({
          messageId: msg.messageId || msg.id,
          taskId: msg.taskId || '',
          text: isDelta ? '' : (msg.text || ''),
          delta: isDelta ? (msg.delta || msg.text || '') : (!msg.text ? msg.delta : ''),
          suggestions: msg.suggestions || msg.options,
          usage: msg.usage,
          wakeup: Boolean(msg.wakeup),
          artifacts: Array.isArray(msg.artifacts) ? msg.artifacts : null,
          isError: Boolean(msg.isError),
        }, convId);
      }
      break;
    }
    case 'thinking':
    case 'reasoning':
    case 'agent.thinking':
    case 'thinking.delta':
    case 'reasoning.delta': {
      const chunk = msg.delta || msg.text || '';
      if (msg.type.endsWith('.delta') || msg.stream === 'delta') rt.thinkingText += chunk;
      else if (chunk) rt.thinkingText = chunk;
      const th = getThreadById(convId);
      const last = th.messages[th.messages.length - 1];
      if (last && last.role === 'agent') {
        last.thinking = rt.thinkingText;
      }
      if (isActive) renderChatMessagesOnly();
      break;
    }
    case 'task.step': {
      if (msg.isSubagent) {
        // Subagent internal steps belong inside the Dynamic Task Detail Modal, never main chat bubbles
        break;
      }
      const stepId = msg.stepId || `step-${Date.now()}`;
      const th = getThreadById(convId);
      // Late step update belonging to an earlier turn (e.g., delegate doneStep while user asks 1+1 or during wakeup)
      if (msg.taskId && rt.activeTaskId && msg.taskId !== rt.activeTaskId) {
        const ownerMsg = [...th.messages].reverse().find((m) => m && m.role === 'agent' && m.taskId === msg.taskId);
        if (ownerMsg) {
          const mSteps = Array.isArray(ownerMsg.steps) ? ownerMsg.steps : [];
          const prev = mSteps.find((s) => s.stepId === stepId);
          const patched = {
            stepId,
            title: msg.title || prev?.title || 'Step',
            humanTitle: msg.humanTitle || prev?.humanTitle || '',
            humanDetail: msg.humanDetail || prev?.humanDetail || '',
            stepCategory: msg.stepCategory || prev?.stepCategory || '',
            scriptCmd: msg.scriptCmd || prev?.scriptCmd || '',
            scriptLang: msg.scriptLang || prev?.scriptLang || '',
            scriptOutput: msg.scriptOutput !== undefined ? msg.scriptOutput : (prev?.scriptOutput || ''),
            images: Array.isArray(msg.images) && msg.images.length ? msg.images : (prev?.images || []),
            durationMs: typeof msg.durationMs === 'number' ? msg.durationMs : (prev?.durationMs || 0),
            isSubagent: false,
            subagentRole: msg.subagentRole || prev?.subagentRole || '',
            subConvId: msg.subConvId || prev?.subConvId || '',
            status: msg.status || 'running',
            detail: msg.humanDetail || msg.detail || prev?.detail || '',
            ts: msg.ts || Date.now(),
          };
          if (prev) Object.assign(prev, patched);
          else mSteps.push(patched);
          ownerMsg.steps = mSteps;
          saveThreads();
          if (isActive) renderChatMessagesOnly();
        }
        break;
      }
      if (rt.isWakeupRunning) break;
      const existing = rt.steps.find((s) => s.stepId === stepId);
      const entry = {
        stepId,
        title: msg.title || 'Step',
        humanTitle: msg.humanTitle || existing?.humanTitle || '',
        humanDetail: msg.humanDetail || existing?.humanDetail || '',
        stepCategory: msg.stepCategory || existing?.stepCategory || '',
        scriptCmd: msg.scriptCmd || existing?.scriptCmd || '',
        scriptLang: msg.scriptLang || existing?.scriptLang || '',
        scriptOutput: msg.scriptOutput !== undefined ? msg.scriptOutput : (existing?.scriptOutput || ''),
        images: Array.isArray(msg.images) && msg.images.length ? msg.images : (existing?.images || []),
        durationMs: typeof msg.durationMs === 'number' ? msg.durationMs : (existing?.durationMs || 0),
        isSubagent: false,
        subagentRole: msg.subagentRole || existing?.subagentRole || '',
        subConvId: msg.subConvId || existing?.subConvId || '',
        status: msg.status || 'running',
        detail: msg.humanDetail || msg.detail || '',
        ts: msg.ts || Date.now(),
      };
      if (existing) Object.assign(existing, entry);
      else rt.steps.push(entry);
      const readableStep = entry.humanTitle || humanizeToolAction(entry.title);
      addLog(readableStep, convId);
      const last = th.messages[th.messages.length - 1];
      if (last && last.role === 'agent' && !last.wakeup && (!last.taskId || !msg.taskId || last.taskId === msg.taskId)) {
        last.steps = rt.steps.slice();
      }
      if (isActive) {
        renderChatMessagesOnly();
        if (state.inspectorOpen && state.inspectorTab === 'live') renderInspector();
      }
      break;
    }
    case 'terminal.start': {
      const rid = String(msg.runId || '');
      if (!rid) break;
      if (!(state._completedTermIds instanceof Set)) state._completedTermIds = new Set();
      if (state._completedTermIds.has(rid)) break;
      if (!Array.isArray(state.liveTerminalRuns)) state.liveTerminalRuns = [];
      let run = state.liveTerminalRuns.find((r) => r.id === rid);
      if (!run) {
        run = {
          id: rid,
          sessionId: String(msg.sessionId || convId || ''),
          language: String(msg.language || 'bash'),
          cmd: String(msg.cmd || ''),
          chunks: [],
          lastChunkSeq: 0,
          status: 'running',
          ts: Number(msg.ts || Date.now()),
        };
        state.liveTerminalRuns.push(run);
        if (state.liveTerminalRuns.length > 40) state.liveTerminalRuns.splice(0, state.liveTerminalRuns.length - 40);
      } else {
        run.cmd = String(msg.cmd || run.cmd || '');
        run.language = String(msg.language || run.language || 'bash');
        // Never revert a completed/failed/stopped run back to 'running' on duplicate/replayed start events
        if (run.status !== 'done' && run.status !== 'error' && run.status !== 'stopped') {
          run.status = 'running';
        }
      }
      if (typeof state._termOnEvent === 'function') {
        try { state._termOnEvent('start', run); } catch { /* ignore */ }
      }
      if (isActive) {
        renderChatMessagesOnly();
        if (state.inspectorOpen && state.inspectorTab !== 'terminal' && state.inspectorTab !== 'browser') {
          renderInspector();
        }
      }
      break;
    }
    case 'terminal.chunk': {
      const rid = String(msg.runId || '');
      if (!rid) break;
      if (!(state._completedTermIds instanceof Set)) state._completedTermIds = new Set();
      if (!Array.isArray(state.liveTerminalRuns)) state.liveTerminalRuns = [];
      let run = state.liveTerminalRuns.find((r) => r.id === rid);
      if (!run) {
        run = {
          id: rid,
          sessionId: String(msg.sessionId || convId || ''),
          language: 'bash',
          cmd: '',
          chunks: [],
          lastChunkSeq: 0,
          status: state._completedTermIds.has(rid) ? 'done' : 'running',
          ts: Number(msg.ts || Date.now()),
        };
        state.liveTerminalRuns.push(run);
      }
      const seq = Number(msg.chunkSeq || 0);
      if (seq > 0 && seq <= Number(run.lastChunkSeq || 0)) break;
      run.lastChunkSeq = seq > 0 ? seq : (Number(run.lastChunkSeq || 0) + 1);
      const chunkItem = { stream: String(msg.stream || 'stdout'), text: String(msg.chunk || '') };
      run.chunks.push(chunkItem);
      if (run.chunks.length > 2000) run.chunks.splice(0, run.chunks.length - 2000);
      if (typeof state._termOnEvent === 'function') {
        try { state._termOnEvent('chunk', run, chunkItem); } catch { /* ignore */ }
      }
      break;
    }
    case 'terminal.done': {
      const rid = String(msg.runId || '');
      if (!rid) break;
      if (!(state._completedTermIds instanceof Set)) state._completedTermIds = new Set();
      state._completedTermIds.add(rid);
      if (state._completedTermIds.size > 200) {
        const first = state._completedTermIds.values().next().value;
        state._completedTermIds.delete(first);
      }
      if (!Array.isArray(state.liveTerminalRuns)) state.liveTerminalRuns = [];
      let run = state.liveTerminalRuns.find((r) => r.id === rid);
      const finalStatus = msg.stopped ? 'stopped' : (msg.ok ? 'done' : 'error');
      if (!run) {
        run = {
          id: rid,
          sessionId: String(msg.sessionId || convId || ''),
          language: 'bash',
          cmd: '',
          chunks: [],
          lastChunkSeq: 0,
          status: finalStatus,
          ts: Number(msg.ts || Date.now()),
        };
        state.liveTerminalRuns.push(run);
      } else {
        run.status = finalStatus;
      }
      run.ok = Boolean(msg.ok);
      run.exitCode = Number(msg.exitCode ?? 0);
      run.elapsedMs = Number(msg.elapsedMs || 0);
      run.timedOut = Boolean(msg.timedOut);
      run.stopped = Boolean(msg.stopped);
      if (typeof state._termOnEvent === 'function') {
        try { state._termOnEvent('done', run); } catch { /* ignore */ }
      }
      if (isActive) {
        renderChatMessagesOnly();
      }
      break;
    }
    case 'agent.phase': {
      const phase = String(msg.phase || msg.status || '').toLowerCase();
      rt.phase = phase;
      const terminal = ['done', 'completed', 'idle', 'error', 'failed', 'cancelled', 'canceled'].includes(phase);
      rt.running = !terminal;
      const en = state.lang === 'en';
      let logText = '';
      if (phase === 'retrying') {
        const retry = Number(msg.retry || 1);
        const maxRetries = Number(msg.maxRetries || 5);
        rt.retryInfo = { retry, maxRetries, delayMs: Number(msg.delayMs || 0), reason: String(msg.reason || '') };
        logText = en ? `Reconnecting model (${retry}/${maxRetries})…` : `模型重连 (${retry}/${maxRetries})…`;
      } else {
        rt.retryInfo = null;
        if (phase === 'running') logText = en ? 'Working on your request...' : '正在思考与处理…';
        else if (phase === 'done' || phase === 'completed') logText = en ? 'Completed' : '处理完成';
        else if (phase === 'cancelled' || phase === 'canceled') logText = en ? 'Stopped' : '已停止本次回复';
        else if (phase === 'error' || phase === 'failed') logText = msg.error ? String(msg.error) : (en ? 'Could not complete this response' : '本次回复未能完成');
        else logText = phase;
      }
      if (logText) addLog(logText, convId);
      if (phase === 'error' || phase === 'failed') {
        const th = getThreadById(convId);
        const last = th.messages[th.messages.length - 1];
        if (!last || last.role === 'user' || !String(last.text || '').trim()) {
          upsertAssistantMessage({
            messageId: msg.messageId || `err-${Date.now()}`,
            text: msg.error || (en
              ? "Sorry, I couldn't complete this response. Please try again or switch models."
              : '抱歉，本次回复未能成功生成，请稍后重试或切换其他模型。'),
            isError: true,
          }, convId);
        }
      }
      if (terminal) {
        rt.isWakeupRunning = false;
        state._lastTracesFetchAt = 0;
        void refreshTracesForTopbar(true);
      }
      renderSidebar();
      if (isActive) {
        updateTopbarStatus();
        updateComposerButton();
        renderChatMessagesOnly();
        if (state.inspectorOpen && state.inspectorTab === 'live') renderInspector();
      }
      break;
    }
    case 'conversation.titled': {
      const targetTh = getThreadById(convId);
      if (targetTh && msg.title && !targetTh.userRenamed && !targetTh.isPrimary) {
        targetTh.title = String(msg.title).trim().slice(0, 48);
        saveThreads();
        renderSidebar();
        if (isActive) renderTopbar();
      }
      break;
    }
    case 'task.queued': {
      if (isActive && msg.kind === 'user') {
        toast(state.lang === 'en' ? 'Queued — will reply right after the current message' : '已加入回复队列，将在当前回复完成后继续处理');
      }
      break;
    }
    case 'trace.updated': {
      state._lastTracesFetchAt = 0;
      void refreshTracesForTopbar(true);
      if (state.inspectorOpen && state.inspectorTab === 'live') renderInspector();
      break;
    }
    case 'sandbox.request': {
      const reqId = msg.requestId || msg.id;
      if (reqId && !rt.pendingSandbox.some((r) => r.requestId === reqId)) {
        rt.pendingSandbox.push({
          requestId: reqId,
          reason: msg.reason || msg.message || '',
          url: msg.url || '',
          host: msg.host || '',
        });
      }
      addLog(state.lang === 'en' ? 'Waiting for your confirmation to open browser' : '等待你确认开启浏览器', convId);
      if (isActive) {
        renderChatMessagesOnly();
        if (state.inspectorOpen) renderInspector();
      }
      break;
    }
    case 'sandbox.url': {
      if (msg.url) {
        if (rt.browserSession && (!msg.sessionId || rt.browserSession.sessionId === msg.sessionId)) {
          rt.browserSession.url = msg.url;
        }
        if (state.browserSession && (!msg.sessionId || state.browserSession.sessionId === msg.sessionId)) {
          state.browserSession.url = msg.url;
        }
        if (isActive) renderBrowserStageOnly();
      }
      break;
    }
    case 'sandbox.ready': {
      rt.pendingSandbox = rt.pendingSandbox.filter((r) => r.requestId !== msg.requestId);
      if (msg.sessionId && (msg.token || msg.viewerPath)) {
        const nextSess = {
          sessionId: msg.sessionId,
          token: msg.token || '',
          wsPath: msg.wsPath || '',
          viewerPath: msg.viewerPath || '',
          vncWsPath: msg.vncWsPath || '',
          streamMode: msg.streamMode || (msg.vncWsPath ? 'vnc' : 'cdp'),
          url: msg.url || '',
          owner: msg.owner || 'agent',
          tabs: [],
        };
        if (rt.browserSession && rt.browserSession.sessionId === msg.sessionId) {
          rt.browserSession = { ...rt.browserSession, ...nextSess, url: nextSess.url || rt.browserSession.url };
        } else {
          rt.browserSession = nextSess;
        }
        if (isActive) {
          state.inspectorOpen = true;
          state.inspectorTab = 'browser';
          if (rt.browserSession.streamMode === 'v4-desktop') {
            if (inspectorEl) {
              const curW = parseInt(getComputedStyle(inspectorEl).getPropertyValue('--ins-w') || '420', 10) || 420;
              if (curW < 640) inspectorEl.style.setProperty('--ins-w', '680px');
            }
          } else {
            attachMirrorSocket(rt.browserSession);
          }
          if (state.view !== 'chat') {
            setView('chat');
          } else {
            renderInspector();
            renderBrowserStageOnly();
            renderTopbar();
          }
        }
      }
      if (isActive) renderChatMessagesOnly();
      break;
    }
    case 'sandbox.idle':
    case 'sandbox.release':
    case 'sandbox.denied': {
      if (msg.requestId) rt.pendingSandbox = rt.pendingSandbox.filter((r) => r.requestId !== msg.requestId);
      if (msg.type === 'sandbox.release') {
        if (isActive) {
          detachMirrorSocket();
          state.browserExpanded = false;
          closeRemoteBrowserModalDom();
          mountedBrowserFrame.sessionId = '';
          mountedBrowserFrame.expanded = false;
          mountedBrowserFrame.embedSrc = '';
          mountedBrowserFrame.node = null;
          if (browserPaneHostEl) browserPaneHostEl.textContent = '';
        }
        rt.browserSession = null;
        if (isActive) {
          renderBrowserStageOnly();
          if (state.inspectorOpen) renderInspector();
        }
      }
      if (isActive) renderChatMessagesOnly();
      break;
    }
    case 'preferences.updated': {
      const pr = msg.preferences || {};
      if (pr.lang && ['en', 'zh-CN'].includes(pr.lang) && pr.lang !== state.lang) {
        state.lang = pr.lang;
        try { localStorage.setItem('mio_lang', pr.lang); } catch {}
        if (typeof renderAll === 'function') renderAll();
      }
      if (pr.theme && ['light', 'dark'].includes(pr.theme) && pr.theme !== state.theme) {
        state.theme = pr.theme;
        document.documentElement.dataset.theme = pr.theme === 'dark' ? 'dark' : '';
        try { localStorage.setItem('mio_theme', pr.theme); } catch {}
      }
      break;
    }
    case 'platform_settings.updated': {
      const en = state.lang === 'en';
      const tw = state.lang === 'zh-TW';
      toast(en ? 'Platform setting applied.' : (tw ? '平台設定已生效' : '平台设置已生效'));
      break;
    }
    case 'approval_created': {
      const apr = msg.approval;
      if (apr && apr.id) {
        if (!Array.isArray(state.approvals)) state.approvals = [];
        if (!state.approvals.some((a) => a.id === apr.id)) {
          state.approvals.unshift(apr);
          if (apr.status === 'pending') {
            toast(state.lang === 'en' ? `Approval needed: ${apr.title || 'Action'}` : `待你确认：${apr.title || '操作'}`);
          }
        }
        renderTopbar();
        const curThId = currentThread()?.id;
        if (state.view === 'chat') {
          renderChatMessagesOnly();
          if (apr.status === 'pending' && (!apr.sessionId || apr.sessionId === curThId) && chatStageEl) {
            chatStageEl.scrollTop = chatStageEl.scrollHeight;
          }
        }
        if (state.inspectorOpen) renderInspector();
      }
      break;
    }
    case 'approval_resolved': {
      const apr = msg.approval;
      if (apr && apr.id && Array.isArray(state.approvals)) {
        state.approvals = state.approvals.map((a) => (a.id === apr.id ? apr : a));
        renderTopbar();
        if (state.view === 'chat') renderChatMessagesOnly();
        if (state.inspectorOpen) renderInspector();
      }
      break;
    }
    case 'doc.created': {
      const doc = msg.doc;
      if (doc && (doc.id || doc.docId)) {
        const th = getThreadById(convId);
        const last = th.messages[th.messages.length - 1];
        const card = { id: doc.id || doc.docId, title: doc.title || doc.name || 'document.md', updatedAt: doc.updatedAt || Date.now() };
        if (last && last.role === 'agent') {
          if (!Array.isArray(last.docCards)) last.docCards = [];
          if (!last.docCards.some((d) => d.id === card.id)) last.docCards.push(card);
        } else {
          upsertAssistantMessage({ messageId: `doc-${card.id}`, text: '' }, convId);
          const createdLast = th.messages[th.messages.length - 1];
          if (createdLast) createdLast.docCards = [card];
        }
        saveThreads();
        if (isActive) {
          renderChatMessagesOnly();
          if (state.inspectorOpen && state.inspectorTab === 'docs') renderInspector();
        }
      }
      break;
    }
    case 'approval.required': {
      const id = msg.approvalId || msg.id;
      if (id && !rt.pendingApprovals.some((a) => a.id === id)) {
        rt.pendingApprovals.push({ id, title: msg.title || msg.action || t('actionApproval'), detail: msg.detail || msg.reason || '' });
      }
      if (isActive) {
        renderChatMessagesOnly();
        if (state.inspectorOpen) renderInspector();
      }
      break;
    }
    case 'plan.draft': {
      const id = msg.planId || msg.id || `plan-${Date.now()}`;
      rt.pendingPlans = [{ id, text: msg.planText || msg.text || msg.plan || '' }];
      if (isActive) renderChatMessagesOnly();
      break;
    }
    case 'agent.question': {
      rt.pendingQuestion = {
        taskId: msg.taskId || rt.activeTaskId,
        questionId: msg.questionId || msg.id,
        question: msg.question || msg.text || '',
        options: Array.isArray(msg.options) ? msg.options : [],
      };
      if (isActive) renderChatMessagesOnly();
      break;
    }
    case 'activity.log': {
      if (msg.message || msg.text) {
        addLog(msg.message || msg.text, convId);
        if (isActive && state.inspectorOpen && state.inspectorTab === 'live') renderInspector();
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
  if (!prompt) return;
  // Auto-start guest session if user dismissed the first-visit modal and started chatting directly
  if (!state.auth?.authenticated) {
    try {
      const gr = await fetch('/api/auth/guest', { method: 'POST', credentials: 'same-origin' });
      const gd = await gr.json().catch(() => ({}));
      if (gd?.ok && gd.sessionToken) identity.setSessionToken(gd.sessionToken);
      await refreshAuthState(false);
    } catch { /* ignore */ }
  }
  // QA-25: Materialize pending new chat into state.threads ONLY on first actual send
  if (state.pendingNewChat) {
    const newId = state.pendingNewChat.id || identity.newConversation();
    const newTh = {
      id: newId,
      title: prompt.slice(0, 28),
      messages: [],
      draftText: '',
      draftAttachments: [],
      personaId: state.pendingNewChat.personaId || state.activePersonaId || '',
      updatedAt: Date.now(),
    };
    state.threads.unshift(newTh);
    state.activeThreadId = newId;
    identity.setConversationId(newId);
    state.pendingNewChat = null;
  }
  const th = currentThread();
  const convId = th.id;
  state.activeThreadId = convId;
  const rt = getRuntime(convId);
  if (rt.running) return;
  if (!Array.isArray(th.messages)) th.messages = [];
  // QA-28: Never overwrite main session's fixed title
  if (!th.title && !isPrimaryThread(th)) th.title = prompt.slice(0, 28);
  const sentMentions = Array.isArray(state._pendingMentions) ? state._pendingMentions.slice() : [];
  th.messages.push({ id: `u-${Date.now()}`, role: 'user', text: prompt, mentions: sentMentions, ts: Date.now() });
  th.updatedAt = Date.now();
  saveThreads();

  rt.running = true;
  rt.phase = 'running';
  rt.thinkingText = '';
  rt.steps = [];
  rt.pendingQuestion = null;
  state.activePrompt = prompt;
  chatAutoScrollPinned = true;
  renderSidebar();
  if (convId === state.activeThreadId) {
    renderChatMessagesOnly({ forceScroll: true });
    updateTopbarStatus();
    updateComposerButton();
  }

  try {
    const activeModel = state.models.find((m) => (typeof m === 'string' ? m : m.id) === state.selectedModel);
    const cap = activeModel && typeof activeModel === 'object' ? activeModel.thinkingCapability : null;
    let thinkingPayload;
    if (cap && cap.mode === 'toggleable') thinkingPayload = { enabled: state.thinkingEnabled };
    else if (cap && cap.mode === 'effort') thinkingPayload = { effort: state.thinkingEffort };
    const attachedList = Array.isArray(state.attachedConnectors) && state.attachedConnectors.length
      ? state.attachedConnectors.map((c) => ({ connector_id: c.id || c.connector_id, slug: c.slug || c.name, name: c.name || c.slug }))
      : undefined;
    state.attachedConnectors = [];
    const body = {
      prompt,
      conversationId: convId,
      idempotencyKey: `idem-${convId}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      model: state.selectedModel || undefined,
      thinking: thinkingPayload,
      lang: state.lang,
      planMode: state.planMode ? 'draft' : undefined,
      personaId: state.activePersonaId || undefined,
      readGlobalMemory: currentThread()?.readGlobalMemory !== false,
      attached_connectors: attachedList,
      mentions: sentMentions.length ? sentMentions : undefined,
      attachments: state.attachments.length ? state.attachments.map((a) => a.id || a.path || a.name) : undefined,
    };
    state._pendingMentions = [];
    state.attachments = [];
    renderAttachments();

    let res;
    try {
      res = await api.createTask(body);
    } catch (firstErr) {
      if (firstErr?.status === 409 && firstErr?.payload?.error === 'CONNECTOR_DISABLED' && firstErr?.payload?.connectorId) {
        const cid = firstErr.payload.connectorId;
        const cname = firstErr.payload.name || cid;
        const okEnable = window.confirm(
          state.lang === 'en'
            ? `Connector "${cname}" is currently disabled. Enable it now and continue?`
            : `连接器「${cname}」当前未启用，是否先启用后继续？`,
        );
        if (okEnable) {
          await api.toggleConnector(cid, true);
          res = await api.createTask({ ...body, idempotencyKey: `idem-${convId}-${Date.now()}-retry` });
        } else {
          throw firstErr;
        }
      } else {
        throw firstErr;
      }
    }
    rt.activeTaskId = res?.taskId || res?.id || '';
    addLog(state.lang === 'en' ? 'Request received, starting...' : '已收到消息，开始处理', convId);

    // If gateway returned an immediate synchronous reply alongside SSE
    const reply = res?.reply || res?.answer || res?.message;
    if (typeof reply === 'string' && reply.trim()) {
      upsertAssistantMessage({ messageId: res.messageId || `sync-${Date.now()}`, text: reply.trim() }, convId);
      rt.running = false;
      rt.phase = 'done';
      renderSidebar();
      if (convId === state.activeThreadId) {
        updateTopbarStatus();
        updateComposerButton();
      }
    }
  } catch (err) {
    rt.running = false;
    rt.phase = 'error';
    const msg = describeApiError(err);
    const friendly = msg || (state.lang === 'en'
      ? 'Failed to send request. Please try again.'
      : '发送失败，请稍后重试。');
    upsertAssistantMessage({ messageId: `err-${Date.now()}`, text: friendly, isError: true }, convId);
    toast(friendly, true);
    renderSidebar();
    if (convId === state.activeThreadId) {
      updateTopbarStatus();
      updateComposerButton();
    }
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
    if (res?.sessionId && (res?.token || res?.viewerPath)) {
      state.browserSession = {
        sessionId: res.sessionId,
        token: res.token || '',
        wsPath: res.wsPath || '',
        viewerPath: res.viewerPath || '',
        vncWsPath: res.vncWsPath || '',
        streamMode: res.streamMode || (res.vncWsPath ? 'vnc' : 'cdp'),
        url: res.url || '',
        owner: res.owner || 'agent',
        tabs: [],
      };
      if (state.browserSession.streamMode !== 'v4-desktop') {
        attachMirrorSocket(state.browserSession);
      }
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

let browserOpening = false;
async function openBrowserManual() {
  if (state.browserSession) {
    state.inspectorOpen = true;
    state.inspectorTab = 'browser';
    if (state.view !== 'chat') {
      setView('chat');
    } else {
      renderInspector();
      renderBrowserStageOnly();
      renderTopbar();
    }
    return;
  }
  if (browserOpening) return;
  browserOpening = true;
  state.browserOpening = true;
  if (state.inspectorOpen) renderInspector();
  try {
    const _tw0 = state.lang === 'zh-TW';
    toast(state.lang === 'en' ? 'Opening browser…' : (_tw0 ? '正在開啟瀏覽器…' : '正在打开浏览器…'));
    let v4Res = null;
    try {
      const r4 = await fetch('/api/mirror/sandbox/acquire', {
        method: 'POST', credentials: 'same-origin',
        headers: { 'content-type': 'application/json', ...(identity.headers ? identity.headers() : {}) },
        body: JSON.stringify({
          conversationId: state.activeThreadId || currentThread()?.id || 'default',
          silent: true,
        }),
      });
      if (r4.ok) v4Res = await r4.json();
    } catch {}
    if (v4Res?.sessionId && v4Res?.viewerPath) {
      state.browserSession = {
        sessionId: v4Res.sessionId, streamMode: 'v4-desktop', viewerPath: v4Res.viewerPath,
        url: v4Res.url || v4Res.currentUrl || 'https://example.com', owner: v4Res.owner || 'agent',
        width: v4Res.width || 1280, height: v4Res.height || 800,
      };
      state.inspectorOpen = true; state.inspectorTab = 'browser';
      if (inspectorEl) {
        const curW = parseInt(getComputedStyle(inspectorEl).getPropertyValue('--ins-w') || '420', 10) || 420;
        if (curW < 640) inspectorEl.style.setProperty('--ins-w', '680px');
      }
      if (state.view !== 'chat') {
        setView('chat');
      } else {
        renderInspector();
        renderBrowserStageOnly();
        renderTopbar();
      }
      return;
    }
    const res = await api.createSession({ url: 'https://example.com' });
    if (res?.sessionId && res?.token) {
      state.browserSession = {
        sessionId: res.sessionId,
        token: res.token,
        wsPath: res.wsPath,
        vncWsPath: res.vncWsPath || '',
        streamMode: res.streamMode || (res.vncWsPath ? 'vnc' : 'cdp'),
        url: res.url || 'https://example.com',
        owner: res.owner || 'human',
        activeTargetId: res.activeTargetId || '',
        width: res.width || 1280,
        height: res.height || 800,
        tabs: Array.isArray(res.tabs) ? res.tabs : [],
      };
      state.inspectorOpen = true;
      state.inspectorTab = 'browser';
      if (state.view !== 'chat') {
        setView('chat');
      } else {
        renderInspector();
        renderBrowserStageOnly();
        renderTopbar();
      }
      attachMirrorSocket(state.browserSession);
    }
  } catch (err) {
    toast(describeApiError(err), true);
  } finally {
    browserOpening = false;
    state.browserOpening = false;
    if (state.inspectorOpen) renderInspector();
  }
}

/* ==========================================================================
   DOM Skeleton & Rendering
   ========================================================================== */
const appRoot = document.getElementById('app');

let sidebarEl, topbarTitleEl, statusPillWrapEl, statusPillEl, statusTextEl, statusPopoverEl, topProgressEl, memoryToggleEl, themeBtnEl, langBtnEl, browserBtnEl, inspectorBtnEl, inspectorTitleEl, inspectorTabsEl;
let statusPopoverOpen = false;
let statusPopoverHideTimer = null;
let tracesFetchPromise = null;
let inspectorTabIndicatorEl = null;
let browserPaneHostEl = null;
const mountedBrowserFrame = { sessionId: '', expanded: false, embedSrc: '', node: null };
let lastRenderedInspectorTab = '';
let lastInspectorWasVisible = false;
let inspectorResizeBound = false;

function syncInspectorTabIndicator(immediate = false) {
  if (!inspectorTabsEl || !inspectorTabIndicatorEl) return;
  const activeBtn = inspectorTabsEl.querySelector('.ins-tab.active');
  if (!activeBtn || activeBtn.offsetWidth <= 0 || inspectorTabsEl.style.display === 'none') {
    inspectorTabIndicatorEl.style.opacity = '0';
    return;
  }
  const left = activeBtn.offsetLeft;
  const width = activeBtn.offsetWidth;
  if (immediate) {
    inspectorTabIndicatorEl.classList.add('no-anim');
    inspectorTabIndicatorEl.style.width = `${width}px`;
    inspectorTabIndicatorEl.style.transform = `translate3d(${left}px, 0, 0)`;
    inspectorTabIndicatorEl.style.opacity = '1';
    void inspectorTabIndicatorEl.offsetWidth;
    requestAnimationFrame(() => {
      if (inspectorTabIndicatorEl) inspectorTabIndicatorEl.classList.remove('no-anim');
    });
  } else {
    inspectorTabIndicatorEl.style.width = `${width}px`;
    inspectorTabIndicatorEl.style.transform = `translate3d(${left}px, 0, 0)`;
    inspectorTabIndicatorEl.style.opacity = '1';
  }
}
const linkPreviewCache = new Map();

function pulseTopProgress() {
  const el = topProgressEl;
  if (!el) return;
  window.clearTimeout(el._timer);
  window.clearTimeout(el._hideTimer);
  el.classList.add('active');
  el.style.width = '68%';
  el._timer = window.setTimeout(() => {
    el.style.width = '100%';
    el._hideTimer = window.setTimeout(() => {
      el.classList.remove('active');
      el.style.width = '0%';
    }, 180);
  }, 180);
}

function enhanceRawLinks(container) {
  if (!container || typeof container.querySelectorAll !== 'function') return;
  const links = container.querySelectorAll('a.md__link');
  for (const a of links) {
    const href = a.getAttribute('href') || '';
    const txt = (a.textContent || '').trim();
    if (!/^https?:\/\//i.test(href) || !/^https?:\/\//i.test(txt)) continue;
    if (a.dataset.previewDone === '1') continue;
    a.dataset.previewDone = '1';
    a.title = href;
    const applyMeta = (meta) => {
      if (!meta || !meta.title) return;
      const cleanTitle = String(meta.title).trim();
      const domain = String(meta.domain || '').trim();
      if (cleanTitle && !/^https?:\/\//i.test(cleanTitle)) {
        a.textContent = domain ? `${cleanTitle} (${domain})` : cleanTitle;
      }
    };
    if (linkPreviewCache.has(href)) {
      applyMeta(linkPreviewCache.get(href));
      continue;
    }
    api.previewLink(href)
      .then((res) => {
        if (res && res.ok) {
          linkPreviewCache.set(href, res);
          applyMeta(res);
        }
      })
      .catch(() => { /* fallback to raw URL */ });
  }
}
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
  if (next === 'zh-TW' || next === 'zh-HK') next = 'zh-CN';
  if (!I18N[next]) return;
  const reqLang = next;
  state.lang = next;
  state.welcomeCards = [];
  document.documentElement.lang = next;
  writeLS(LANG_KEY, next);
  if (syncRemote) persistPreferencesToBackend({ lang: next });
  renderAll();
  fetch(`/api/welcome/cards?lang=${encodeURIComponent(next)}`, { credentials: 'same-origin' })
    .then((r) => r.json())
    .then((data) => {
      if (state.lang !== reqLang) return;
      if (Array.isArray(data?.cards) && data.cards.length) {
        state.welcomeCards = data.cards;
        if (state.view === 'chat') renderChatMessagesOnly();
      }
    })
    .catch(() => {});
}

function cycleLang() {
  const order = ['zh-CN', 'en'];
  const idx = (order.indexOf(state.lang) + 1) % order.length;
  setLang(order[idx]);
}

function setView(next) {
  state.view = next;
  pulseTopProgress();
  renderSidebar();
  renderTopbar();
  renderMainView();
  renderInspector();
}

function newChat() {
  const prev = currentThread();
  if (prev && !state.pendingNewChat) {
    if (composerInputEl) prev.draftText = composerInputEl.tagName === 'TEXTAREA' ? composerInputEl.value : composerInputEl.textContent;
    prev.draftAttachments = Array.isArray(state.attachments) ? [...state.attachments] : [];
    if (chatStageEl) prev.scrollTop = chatStageEl.scrollTop;
  }
  // QA-25: Enter ephemeral draft mode — do NOT push ghost thread into state.threads until first send
  const draftId = identity.newConversation();
  state.pendingNewChat = { id: draftId, title: '', messages: [], personaId: state.activePersonaId || '' };
  state.draftPrompt = '';
  state.attachments = [];
  detachMirrorSocket();
  setView('chat');
  renderSidebar();
  renderTopbar();
  renderChatMessagesOnly();
  updateTopbarStatus();
  updateComposerButton();
  if (state.inspectorOpen) renderInspector();
  if (composerInputEl) {
    composerInputEl.textContent = '';
    if ('value' in composerInputEl) composerInputEl.value = '';
    composerInputEl.focus();
  }
}

function selectThread(id) {
  const th = state.threads.find((x) => x.id === id);
  if (!th) return;
  const prev = currentThread();
  if (prev && !state.pendingNewChat && prev.id !== th.id) {
    if (composerInputEl) prev.draftText = composerInputEl.tagName === 'TEXTAREA' ? composerInputEl.value : composerInputEl.textContent;
    prev.draftAttachments = Array.isArray(state.attachments) ? [...state.attachments] : [];
    if (chatStageEl) prev.scrollTop = chatStageEl.scrollTop;
  }
  state.pendingNewChat = null;
  state.activeThreadId = th.id;
  state.draftPrompt = th.draftText || '';
  state.attachments = Array.isArray(th.draftAttachments) ? [...th.draftAttachments] : [];
  identity.setConversationId(th.id);
  detachMirrorSocket();
  if (state.browserSession && state.browserSession.streamMode !== 'v4-desktop') attachMirrorSocket(state.browserSession);
  void syncPendingSandbox();
  void hydrateThreadActivity(th.id);
  setView('chat');
  renderSidebar();
  renderTopbar();
  if (chatStageEl && typeof th.scrollTop === 'number' && th.scrollTop > 0) {
    chatStageEl.scrollTop = th.scrollTop;
  }
  updateTopbarStatus();
  updateComposerButton();
  if (state.inspectorOpen) renderInspector();
}

async function deleteThread(id) {
  const en = state.lang === 'en';
  try {
    const res = await api.listScheduled();
    const jobs = Array.isArray(res?.items) ? res.items : [];
    const bound = jobs.filter((j) => j && j.targetMode === 'new_reuse' && String(j.boundConversationId || '') === String(id));
    if (bound.length) {
      const names = bound.map((j) => j.title || j.id).join('、');
      const ok = window.confirm(
        en
          ? `This conversation is reused by scheduled task(s): "${names}". Deleting it will cause the next run to automatically create a new session. Delete anyway?`
          : `该会话正被定时任务「${names}」持续复用，删除后下次定时触发时将自动新建一个会话继续执行。确定删除吗？`,
      );
      if (!ok) return;
      await api.unbindScheduledConversation(id).catch(() => {});
    }
  } catch { /* ignore scheduled check errors */ }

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
    renderSidebar,
    renderTopbar,
    renderInspector,
    renderChatMessagesOnly,
    newChat,
    openChat: (threadId) => {
      if (threadId) selectThread(threadId);
      else setView('chat');
    },
    jumpToApproval: (sessionId, approvalId) => {
      if (sessionId && state.threads.some((x) => x.id === sessionId)) {
        selectThread(sessionId);
      } else {
        setView('chat');
      }
      window.setTimeout(() => {
        const el = approvalId ? document.querySelector(`[data-approval-id="${CSS.escape(String(approvalId))}"]`) : null;
        if (el) {
          el.scrollIntoView({ behavior: 'smooth', block: 'center' });
          el.classList.add('approval-highlight');
          window.setTimeout(() => el.classList.remove('approval-highlight'), 2200);
        }
      }, 120);
    },
    startGoalSession: (goalTitle) => {
      newChat();
      const promptText = state.lang === 'en'
        ? `Let's work on this goal: ${goalTitle}`
        : `我们来推进这个目标：${goalTitle}`;
      state.draftPrompt = promptText;
      if (composerInputEl) {
        composerInputEl.textContent = promptText;
        if ('value' in composerInputEl) composerInputEl.value = promptText;
        composerInputEl.focus();
      }
      updateComposerButton();
    },
    openAiScheduleChat: () => {
      newChat();
      const promptText = state.lang === 'en'
        ? 'I want to create a scheduled task. Please help me confirm the task name, instructions, repeat schedule, and whether to run it in the main session or a dedicated session: '
        : '我想创建一个定时任务，请帮我确认任务名称、执行内容、执行频率与时间，以及是在主会话还是新建独立会话执行：';
      state.draftPrompt = promptText;
      if (composerInputEl) {
        composerInputEl.textContent = promptText;
        if ('value' in composerInputEl) composerInputEl.value = promptText;
        composerInputEl.focus();
      }
      updateComposerButton();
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
  const prevScrollEl = sidebarEl.querySelector('.thread-scroll-list');
  if (prevScrollEl && prevScrollEl.scrollHeight > prevScrollEl.clientHeight && prevScrollEl.scrollTop > 0) {
    sidebarThreadScrollTop = prevScrollEl.scrollTop;
  }
  sidebarEl.textContent = '';

  const wsCollapsed = readLS('mio_ws_group_collapsed', '1') === '1';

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
    { class: `btn-new ${state.pendingNewChat ? 'active' : ''}`, title: t('newChat'), onClick: newChat },
    icon('plus', 16),
    h('span', { class: 'btn-new-label', text: t('newChat') }),
  );

  const navFixed = h('div', { class: 'sidebar-nav-fixed' });
  for (const item of NAV_PRIMARY()) {
    navFixed.append(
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

  // QA-27: Collapsible workspace group with bidirectional icon-only sync
  const wsHeader = h(
    'button',
    {
      class: `nav-section-toggle ${wsCollapsed ? 'collapsed' : ''}`,
      type: 'button',
      title: t('workspaceGroup'),
      onClick: () => {
        writeLS('mio_ws_group_collapsed', wsCollapsed ? '0' : '1');
        renderSidebar();
      },
    },
    h('span', { class: 'nav-section-label', style: { padding: 0 }, text: t('workspaceGroup') }),
    h('span', { class: 'ws-chevron' }, icon('chevronRight', 13)),
  );
  navFixed.append(wsHeader);

  if (!wsCollapsed) {
    for (const item of NAV_WORKSPACE()) {
      navFixed.append(
        h(
          'button',
          {
            class: `nav-item nav-workspace-item ${state.view === item.id ? 'active' : ''}`,
            title: item.label,
            onClick: () => setView(item.id),
          },
          icon(item.icon, 16),
          h('span', { class: 'nav-label', text: item.label }),
          item.badge ? h('span', { class: 'nav-badge', text: String(item.badge) }) : null,
        ),
      );
    }
  }

  // QA-26 & QA-28: Pinned Main Session (fixed title) + independent scrollable session list with scroll lock
  const mainLabel = state.lang === 'en' ? 'Main Session' : '主会话';
  const indepLabel = state.lang === 'en' ? 'Sessions' : '独立会话';
  const primaryThread = state.threads[state.threads.length - 1];
  const otherThreads = state.threads.slice(0, Math.max(0, state.threads.length - 1));

  const pinnedMainWrap = h('div', { class: 'thread-pinned-wrap' });
  if (primaryThread) {
    pinnedMainWrap.append(
      h(
        'div',
        {
          class: `thread-item thread-main-pinned ${state.view === 'chat' && !state.pendingNewChat && state.activeThreadId === primaryThread.id ? 'active' : ''}`,
          title: mainLabel,
          onClick: () => selectThread(primaryThread.id),
        },
        icon('sparkles', 14),
        h('span', { class: 'thread-title', text: mainLabel }),
      ),
    );
  }

  const pencilSvg = () => {
    const s = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    s.setAttribute('width', '13');
    s.setAttribute('height', '13');
    s.setAttribute('viewBox', '0 0 24 24');
    s.setAttribute('fill', 'none');
    s.setAttribute('stroke', 'currentColor');
    s.setAttribute('stroke-width', '2');
    s.setAttribute('stroke-linecap', 'round');
    s.setAttribute('stroke-linejoin', 'round');
    const p1 = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    p1.setAttribute('d', 'M12 20h9');
    const p2 = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    p2.setAttribute('d', 'M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4L16.5 3.5z');
    s.append(p1, p2);
    return s;
  };

  const startInlineRename = (th, rowEl, titleSpan) => {
    if (rowEl.querySelector('.thread-rename-input')) return;
    const initialTitle = String(th.title || '').trim() || (getThreadDisplayTitle(th) !== t('untitledChat') ? getThreadDisplayTitle(th) : '');
    const inp = h('input', {
      type: 'text',
      class: 'thread-rename-input',
      value: initialTitle,
      maxlength: '48',
      onClick: (ev) => ev.stopPropagation(),
      onMouseDown: (ev) => ev.stopPropagation(),
    });
    let done = false;
    let armed = false;
    const finish = (commit) => {
      if (done) return;
      done = true;
      const cleaned = inp.value.trim().slice(0, 48);
      if (commit && cleaned && cleaned !== th.title) {
        th.title = cleaned;
        th.userRenamed = true;
        saveThreads();
        renderTopbar();
      }
      renderSidebar();
    };
    inp.addEventListener('keydown', (ev) => {
      ev.stopPropagation();
      if (ev.key === 'Enter') { ev.preventDefault(); finish(true); }
      else if (ev.key === 'Escape') { ev.preventDefault(); finish(false); }
    });
    inp.addEventListener('blur', () => {
      if (!armed) return;
      finish(true);
    });
    titleSpan.replaceWith(inp);
    inp.focus();
    inp.select();
    requestAnimationFrame(() => {
      armed = true;
      if (document.activeElement !== inp) {
        inp.focus();
        inp.select();
      }
    });
  };

  const threadScrollList = h('div', { class: 'thread-scroll-list' });
  if (otherThreads.length) {
    threadScrollList.append(h('div', { class: 'nav-section-label', style: { paddingTop: '6px' }, text: indepLabel }));
    for (const th of otherThreads.slice(0, 40)) {
      const titleSpan = h('span', { class: 'thread-title', text: getThreadDisplayTitle(th) });
      const rowEl = h(
        'div',
        {
          class: `thread-item ${state.view === 'chat' && !state.pendingNewChat && state.activeThreadId === th.id ? 'active' : ''}`,
          onClick: () => selectThread(th.id),
          onDblClick: (e) => {
            e.stopPropagation();
            startInlineRename(th, rowEl, titleSpan);
          },
        },
        icon('chat', 14),
        titleSpan,
        h(
          'button',
          {
            type: 'button',
            class: 'thread-rename-btn',
            title: state.lang === 'en' ? 'Rename' : '重命名',
            onMouseDown: (e) => {
              e.preventDefault();
              e.stopPropagation();
            },
            onClick: (e) => {
              e.preventDefault();
              e.stopPropagation();
              startInlineRename(th, rowEl, titleSpan);
            },
          },
          pencilSvg(),
        ),
        h(
          'button',
          {
            type: 'button',
            class: 'thread-del',
            title: state.lang === 'en' ? 'Delete' : '删除',
            onClick: (e) => {
              e.stopPropagation();
              deleteThread(th.id);
            },
          },
          icon('x', 13),
        ),
      );
      threadScrollList.append(rowEl);
    }
  }
  threadScrollList.addEventListener('scroll', () => {
    sidebarThreadScrollTop = threadScrollList.scrollTop;
  });

  const threadSec = h('div', { class: 'thread-section thread-section-flex' }, pinnedMainWrap, threadScrollList);

  const uid = identity.getUserId();
  const isGuest = state.auth?.mode === 'guest' || String(uid || '').startsWith('guest_') || String(uid || '').startsWith('guest-');
  const rawName = String(state.auth?.username || '').trim();
  const fallbackName = /^user-[0-9a-f-]{12,}$/i.test(String(uid || '')) ? (state.lang === 'en' ? 'Account' : (state.lang === 'zh-TW' ? '個人帳號' : '个人账号')) : uid;
  const displayName = isGuest
    ? (state.lang === 'en' ? 'Guest · Sign in' : (state.lang === 'zh-TW' ? '試用中 · 登入' : '试用中 · 登录'))
    : (rawName || fallbackName);
  const footer = h(
    'div',
    { class: 'sidebar-footer' },
    h(
      'button',
      {
        class: 'account-btn',
        title: isGuest ? (state.lang === 'en' ? 'Sign in to account' : '登录正式账号') : displayName,
        onClick: () => {
          if (isGuest) window.location.assign('/login?upgrade=1');
          else openSettingsModal(getPageCtx());
        },
      },
      h('span', { class: 'avatar-circle' }, isGuest ? icon('user', 14) : displayName.slice(0, 1).toUpperCase()),
      h('span', { class: 'account-name', text: displayName }),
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

  sidebarEl.append(brandRow, newBtn, navFixed, threadSec, footer);
  // Lock scroll position synchronously + rAF so clicking a bottom thread never jumps to top
  threadScrollList.scrollTop = sidebarThreadScrollTop;
  requestAnimationFrame(() => {
    threadScrollList.scrollTop = sidebarThreadScrollTop;
  });
}
function getBackgroundTasksForPopover() {
  const raw = Array.isArray(state._cachedTraces) ? state._cachedTraces : [];
  const curConvId = String((state.pendingNewChat && state.pendingNewChat.id) || state.activeThreadId || (identity.getConversationId ? identity.getConversationId() : '') || '');
  const seen = new Set();
  const items = [];
  for (const tr of raw) {
    if (!tr) continue;
    if (String(tr.conversationId || '') !== curConvId) continue;
    if (tr.status !== 'running') continue;
    const id = String(tr.taskId || tr.subConvId || '');
    if (!id || seen.has(id)) continue;
    seen.add(id);
    items.push(tr);
  }
  items.sort((a, b) => {
    const as = a.isSubagentTrace ? 0 : 1;
    const bs = b.isSubagentTrace ? 0 : 1;
    if (as !== bs) return as - bs;
    return Number(b.ts || 0) - Number(a.ts || 0);
  });
  return items.slice(0, 8);
}

function cleanBgTaskTitle(tr) {
  let s = String(tr?.role || tr?.title || tr?.prompt || '').replace(/\s+/g, ' ').trim();
  s = s.replace(/^\s*\[User Explicitly Referenced[^\]]*\]\s*/i, '')
    .replace(/^\s*\[(?:后台子代理完成回报|Background Subagent Update)\]\s*/i, '')
    .replace(/^(?:请帮我|麻烦帮我|帮我|请)\s*/, '');
  return s || (state.lang === 'en' ? 'Background Task' : '后台任务');
}

function renderStatusPopover() {
  if (!statusPopoverEl) return;
  const items = getBackgroundTasksForPopover();
  if (!items.length) {
    statusPopoverOpen = false;
    statusPopoverEl.classList.remove('open');
    statusPopoverEl.textContent = '';
    return;
  }
  statusPopoverEl.classList.toggle('open', statusPopoverOpen);
  if (!statusPopoverOpen) return;
  statusPopoverEl.textContent = '';
  const en = state.lang === 'en';
  const runningCount = items.filter((t) => t.status === 'running').length;

  const head = h(
    'div',
    { class: 'status-tasks-head' },
    h(
      'div',
      { class: 'status-tasks-title-wrap' },
      h('span', { class: 'status-tasks-title', text: en ? 'Subagents & Background Tasks' : '后台子代理与任务' }),
      runningCount > 0 ? h('span', { class: 'status-tasks-count', text: String(runningCount) }) : null,
    ),
    h(
      'button',
      {
        type: 'button',
        class: 'status-tasks-link',
        onClick: () => {
          statusPopoverOpen = false;
          renderStatusPopover();
          if (state.view !== 'chat') setView('chat');
          state.inspectorOpen = true;
          state.inspectorTab = 'live';
          renderInspector();
          renderTopbar();
        },
      },
      en ? 'Open Activity' : '打开动态',
    ),
  );
  statusPopoverEl.append(head);

  if (!items.length) {
    statusPopoverEl.append(
      h('div', {
        class: 'status-tasks-empty',
        text: en ? 'No running subagents or background tasks in this session.' : '当前会话暂无运行中的子代理或后台任务',
      }),
    );
    return;
  }

  const tbody = h('tbody');
  for (const tk of items) {
    const isRunning = tk.status === 'running';
    const isCancelled = tk.status === 'cancelled' || tk.status === 'stopped';
    const isError = tk.status === 'error';
    const isRetrying = isRunning && Number(tk.retry || 0) > 0;
    const statusLabel = isRetrying
      ? (en ? `Reconnecting (${tk.retry}/${tk.maxRetries || 5})` : `模型重连 (${tk.retry}/${tk.maxRetries || 5})`)
      : isRunning
        ? (en ? 'Running' : '执行中')
        : isCancelled
          ? (en ? 'Stopped' : '已停止')
          : isError
            ? (en ? 'Failed' : '失败')
            : (en ? 'Done' : '已完成');
    const stCls = isRunning ? 'is-running' : isCancelled ? 'is-stopped' : isError ? 'is-error' : 'is-done';
    const titleStr = cleanBgTaskTitle(tk);
    const subText = String(tk.summary || '').replace(/\s+/g, ' ').trim();
    const typeLabel = tk.isSubagentTrace ? (en ? 'Subagent' : '子代理') : (en ? 'Task' : '后台任务');

    const actionCell = isRunning
      ? h(
          'button',
          {
            type: 'button',
            class: 'status-task-stop-btn',
            onClick: async (ev) => {
              ev.stopPropagation();
              try {
                if (tk.subConvId && api.cancelSubagent) await api.cancelSubagent(tk.subConvId);
                else if (api.cancelAgent && tk.taskId) await api.cancelAgent(tk.taskId);
                toast(en ? 'Stop requested' : '已请求停止');
                void refreshTracesForTopbar(true);
              } catch (err) {
                toast(describeApiError(err), true);
              }
            },
          },
          en ? 'Stop' : '停止',
        )
      : h(
          'button',
          {
            type: 'button',
            class: 'status-task-view-btn',
            onClick: (ev) => {
              ev.stopPropagation();
              statusPopoverOpen = false;
              renderStatusPopover();
              if (state.view !== 'chat') setView('chat');
              state.inspectorOpen = true;
              state.inspectorTab = 'live';
              renderInspector();
              renderTopbar();
            },
          },
          en ? 'View' : '查看',
        );

    tbody.append(
      h(
        'tr',
        {},
        h(
          'td',
          { class: 'col-task' },
          h('div', { class: 'status-task-name', title: titleStr, text: titleStr }),
          subText ? h('div', { class: 'status-task-sub', title: subText, text: subText }) : null,
        ),
        h('td', { class: 'col-type' }, h('span', { class: `status-type-badge${tk.isSubagentTrace ? ' is-sub' : ''}`, text: typeLabel })),
        h(
          'td',
          { class: 'col-status' },
          h('span', { class: `status-row-pill ${stCls}` }, h('span', { class: 'status-row-dot' }), statusLabel),
        ),
        h('td', { class: 'col-action' }, actionCell),
      ),
    );
  }

  const table = h(
    'table',
    { class: 'status-tasks-table' },
    h(
      'thead',
      {},
      h(
        'tr',
        {},
        h('th', { text: en ? 'Task / Subagent' : '任务 / 子代理' }),
        h('th', { text: en ? 'Type' : '类型' }),
        h('th', { text: en ? 'Status' : '状态' }),
        h('th', { style: { textAlign: 'right' }, text: en ? 'Action' : '操作' }),
      ),
    ),
    tbody,
  );
  statusPopoverEl.append(h('div', { class: 'status-tasks-scroll' }, table));
}

async function refreshTracesForTopbar(force = false) {
  if (!api.listTraces) return;
  if (!force && state._lastTracesFetchAt && Date.now() - state._lastTracesFetchAt < 2500) {
    return;
  }
  if (tracesFetchPromise) return tracesFetchPromise;
  state._lastTracesFetchAt = Date.now();
  tracesFetchPromise = api.listTraces({ limit: 30 }).then((res) => {
    const list = Array.isArray(res?.traces) ? res.traces : [];
    state._cachedTraces = list;
    updateTopbarStatus();
    if (statusPopoverOpen) renderStatusPopover();
  }).catch(() => {}).finally(() => {
    tracesFetchPromise = null;
  });
  return tracesFetchPromise;
}

function updateTopbarStatus() {
  if (!statusPillEl || !statusTextEl) return;
  const en = state.lang === 'en';
  const rt = getRuntime(state.activeThreadId);
  const bgItems = getBackgroundTasksForPopover();
  const runningBg = bgItems.filter((x) => x.status === 'running');
  statusPillEl.className = 'status-pill';
  statusPillEl.classList.toggle('has-bg-tasks', runningBg.length > 0);
  if (rt?.retryInfo) {
    statusPillEl.classList.add('busy');
    statusTextEl.textContent = en
      ? `Reconnecting (${rt.retryInfo.retry}/${rt.retryInfo.maxRetries})…`
      : `模型重连 (${rt.retryInfo.retry}/${rt.retryInfo.maxRetries})…`;
  } else if (state.running) {
    statusPillEl.classList.add('busy');
    statusTextEl.textContent = t('engineBusy');
  } else if (runningBg.length > 0) {
    statusPillEl.classList.add('bg-active');
    statusTextEl.textContent = en
      ? `Collaborating · ${runningBg.length}`
      : `后台协作中 · ${runningBg.length}`;
  } else if (state.health === null || state.health?.ok !== false) {
    statusPillEl.classList.add('online');
    statusTextEl.textContent = t('engineOnline');
  } else {
    statusTextEl.textContent = t('engineOffline');
  }
  if (runningBg.length === 0 && statusPopoverOpen) {
    statusPopoverOpen = false;
  }
  if (statusPopoverOpen || runningBg.length === 0) renderStatusPopover();
}

function renderTopbar() {
  if (!topbarTitleEl) return;
  if (state.view === 'chat') {
    const th = currentThread();
    const mainLabel = state.lang === 'en' ? 'Main Session' : '主会话';
    const title = state.pendingNewChat
      ? (state.lang === 'en' ? 'New Session' : '新建独立会话')
      : isPrimaryThread(th)
        ? mainLabel
        : getThreadDisplayTitle(th);
    topbarTitleEl.textContent = title;
    topbarTitleEl.title = title;
  } else {
    const allNav = [...NAV_PRIMARY(), ...NAV_WORKSPACE()];
    const found = allNav.find((n) => n.id === state.view);
    topbarTitleEl.textContent = found ? found.label : t('navChat');
    topbarTitleEl.title = topbarTitleEl.textContent;
  }
  updateTopbarStatus();
  if (themeBtnEl) {
    themeBtnEl.textContent = '';
    themeBtnEl.title = state.theme === 'dark' ? t('themeDay') : t('themeNight');
    themeBtnEl.setAttribute('aria-label', themeBtnEl.title);
    themeBtnEl.append(icon(state.theme === 'dark' ? 'sun' : 'moon', 15));
  }
  if (langBtnEl) {
    langBtnEl.textContent = '';
    langBtnEl.title = state.lang === 'en' ? 'Switch to 简体中文' : 'Switch to English';
    langBtnEl.setAttribute('aria-label', langBtnEl.title);
    langBtnEl.append(icon('globe', 15));
  }
  if (browserBtnEl) {
    const showInsBtn = state.view === 'chat';
    const th = currentThread();
    const isLive = Boolean(state.browserSession);
    const shotCount = Array.isArray(th?.browserScreenshots) ? th.browserScreenshots.length : 0;
    const isBrowserOpen = state.inspectorOpen && state.inspectorTab === 'browser' && showInsBtn;
    browserBtnEl.style.display = showInsBtn ? '' : 'none';
    browserBtnEl.textContent = '';
    browserBtnEl.classList.toggle('active', isBrowserOpen);
    browserBtnEl.title = isLive
      ? (state.lang === 'en' ? 'View live browser session' : '查看运行中的实时浏览器')
      : shotCount
        ? (state.lang === 'en' ? `View ${shotCount} browser snapshots` : `查看 ${shotCount} 张浏览器截图快照`)
        : (state.lang === 'en' ? 'Browser view & snapshots' : '查看浏览器画面与截图快照');
    browserBtnEl.append(
      icon('monitor', 14),
      state.lang === 'en' ? 'Browser' : '浏览器',
    );
    if (isLive) {
      browserBtnEl.append(h('span', { class: 'topbar-browser-dot' }));
    } else if (shotCount) {
      browserBtnEl.append(h('span', { class: 'topbar-browser-badge', text: String(shotCount) }));
    }
  }
  if (inspectorBtnEl) {
    const showInsBtn = state.view === 'chat';
    const pendingAppTotal = (Array.isArray(state.pendingSandbox) ? state.pendingSandbox.length : 0)
      + (Array.isArray(state.pendingApprovals) ? state.pendingApprovals.length : 0)
      + (Array.isArray(state.approvals) ? state.approvals.filter((a) => a && a.status === 'pending').length : 0);
    inspectorBtnEl.style.display = showInsBtn ? '' : 'none';
    inspectorBtnEl.textContent = '';
    inspectorBtnEl.classList.toggle('active', state.inspectorOpen && state.inspectorTab !== 'browser' && showInsBtn);
    inspectorBtnEl.append(icon('panelRight', 14), t('inspectorTitle'));
    if (pendingAppTotal > 0) {
      inspectorBtnEl.append(h('span', { class: 'topbar-approval-badge', text: String(pendingAppTotal) }));
    }
  }
}

function buildBrowserPanelNode() {
  const en = state.lang === 'en';
  const sess = state.browserSession;
  const th = currentThread();
  const shots = Array.isArray(th?.browserScreenshots) ? th.browserScreenshots : [];

  const wrap = h('div', { class: 'browser-panel-wrap' });
  if (!sess) {
    if (shots.length) {
      wrap.append(
        h('div', { class: 'nav-section-label', text: en ? 'Session Browser Snapshots' : '本次任务浏览器关键截图' }),
        h(
          'div',
          { class: 'browser-shot-strip' },
          ...shots.map((sh) =>
            h(
              'div',
              {
                class: 'browser-shot-thumb',
                title: sh.url || sh.label,
                onClick: () => openModal(sh.label || 'Screenshot', h('img', { src: sh.dataUrl, style: { width: '100%', borderRadius: '8px' } }), { wide: true }),
              },
              h('img', { src: sh.dataUrl, alt: sh.label }),
              h('span', { class: 'browser-shot-caption', text: sh.label }),
            ),
          ),
        ),
      );
    } else {
      wrap.append(
        h(
          'div',
          { class: 'card', style: { textAlign: 'center', padding: '24px' } },
          h('div', { class: 'list-row-title', text: en ? 'Cloud Browser Idle' : '云端浏览器未开启' }),
          h('div', { class: 'list-row-sub', style: { marginTop: '6px' }, text: en ? 'Browser opens on demand when MioAgent needs to browse, or launch it directly below.' : '助手需要操作网页时会自动开启，你也可以随时手动打开。' }),
          h(
            'div',
            { style: { marginTop: '14px', display: 'flex', gap: '8px', justifyContent: 'center', flexWrap: 'wrap' } },
            h(
              'button',
              { class: 'btn btn-primary btn-sm', type: 'button', onClick: () => void openBrowserManual() },
              icon('monitor', 13),
              en ? 'Launch Cloud Browser' : '手动开启云端浏览器',
            ),
            h(
              'button',
              {
                class: 'btn btn-sm',
                type: 'button',
                onClick: () => void sendPrompt(en ? 'Open example.com in the cloud browser and summarize what is on the page.' : '请用云端浏览器打开 example.com 并帮我概括页面内容。'),
              },
              en ? 'Try Live Web Lookup' : '试试查实时网页',
            ),
          ),
        ),
      );
    }
    return wrap;
  }

  if (sess.streamMode === 'v4-desktop' && sess.viewerPath) {
    const tw = state.lang === 'zh-TW';
    const qs = `lang=${encodeURIComponent(state.lang || 'zh-CN')}&theme=${encodeURIComponent(state.theme || 'day')}`;
    const embedSrc = `${sess.viewerPath}?${qs}&embed=1`;
    const closeV4Session = async () => {
      const sid = sess.sessionId;
      state.browserSession = null;
      state.browserExpanded = false;
      closeRemoteBrowserModalDom();
      mountedBrowserFrame.sessionId = '';
      mountedBrowserFrame.expanded = false;
      mountedBrowserFrame.embedSrc = '';
      mountedBrowserFrame.node = null;
      if (browserPaneHostEl) browserPaneHostEl.textContent = '';
      renderInspector();
      if (state.view === 'chat') { renderBrowserStageOnly(); renderChatMessagesOnly(); }
      renderTopbar();
      try { await fetch(`/api/v4/browser/sessions/${encodeURIComponent(sid)}`, { method: 'DELETE', credentials: 'same-origin' }); } catch {}
      toast(en ? 'Browser closed.' : (tw ? '已關閉瀏覽器' : '已关闭浏览器'));
    };
    const v4Bar = h('div', { class: 'v4-browser-panel-bar' },
      h('span', { class: 'status-pill online' }, h('span', { class: 'status-dot' }), en ? 'Live Browser' : (tw ? '即時瀏覽器' : '实时浏览器')),
      h('div', { style: { display: 'flex', gap: '6px', alignItems: 'center' } },
        h('button', {
          class: 'btn btn-sm', type: 'button',
          onClick: () => {
            state.browserExpanded = !state.browserExpanded;
            renderV4BrowserModal();
            renderInspector();
          },
        }, state.browserExpanded
          ? (en ? 'Dock to Sidebar' : (tw ? '縮回側邊欄' : '缩回侧边栏'))
          : (en ? 'Expand' : (tw ? '放大視窗' : '放大窗口'))),
        h('button', {
          class: 'btn btn-sm', type: 'button',
          onClick: () => { void closeV4Session(); },
        }, en ? 'Close' : (tw ? '關閉' : '关闭')),
      ),
    );
    if (state.browserExpanded) {
      wrap.append(
        v4Bar,
        h(
          'div',
          { class: 'browser-expanded-placeholder' },
          icon('monitor', 22),
          h('div', { text: en ? 'Cloud Browser is open in the expanded window.' : '云端浏览器已在居中大窗口中展开。' }),
          h(
            'button',
            {
              class: 'btn btn-sm',
              type: 'button',
              onClick: () => {
                state.browserExpanded = false;
                closeRemoteBrowserModalDom();
                renderInspector();
              },
            },
            en ? 'Dock back to sidebar' : '缩回侧边栏',
          ),
        ),
      );
      renderV4BrowserModal();
    } else {
      closeRemoteBrowserModalDom();
      const frame = h('iframe', {
        src: embedSrc,
        title: en ? 'Cloud Browser' : '云端浏览器',
        class: 'v4-browser-panel-frame',
      });
      wrap.append(v4Bar, frame);
    }
    return wrap;
  }

  // Real Chrome multi-tab strip (D-02: NO custom fake address bar!)
  const tabsBar = h('div', { class: 'browser-native-tabs' });
  browserTabsBarEl = tabsBar;
  const tabs = Array.isArray(sess.tabs) && sess.tabs.length
    ? sess.tabs
    : [{ index: 0, title: sess.url || 'New Tab', active: true }];
  tabs.forEach((tb, idx) => {
    const tabIdx = typeof tb.index === 'number' ? tb.index : idx;
    tabsBar.append(
      h(
        'button',
        {
          class: `browser-native-tab ${tb.active ? 'active' : ''}`,
          type: 'button',
          title: tb.url || tb.title || '',
          onClick: async () => {
            try {
              const res = await api.switchTab(sess.sessionId, tabIdx, sess.token);
              if (Array.isArray(res?.tabs)) sess.tabs = res.tabs;
              if (res?.url) sess.url = res.url;
              renderBrowserStageOnly();
            } catch (err) { toast(describeApiError(err), true); }
          },
        },
        h('span', { class: 'browser-tab-title', text: (tb.title || tb.url || 'Tab').slice(0, 22) }),
      ),
    );
  });
  tabsBar.append(
    h(
      'button',
      {
        class: 'browser-native-tab-add',
        type: 'button',
        title: en ? 'New Tab' : '新建标签页',
        text: '+',
        onClick: async () => {
          try {
            const res = await api.newTab(sess.sessionId, 'about:blank', sess.token);
            if (Array.isArray(res?.tabs)) sess.tabs = res.tabs;
            renderBrowserStageOnly();
          } catch (err) { toast(describeApiError(err), true); }
        },
      },
    ),
  );

  // Stream quality selector & current URL indicator
  const qualSel = h(
    'select',
    {
      class: 'select browser-quality-sel',
      'aria-label': 'Stream quality',
      onChange: async (e) => {
        const q = e.target.value;
        sess.quality = q;
        try {
          if (api.setBrowserQuality) await api.setBrowserQuality(sess.sessionId, q, sess.token);
        } catch { /* ignore */ }
      },
    },
    h('option', { value: 'low', text: en ? 'Smooth' : '流畅', selected: sess.quality === 'low' }),
    h('option', { value: 'medium', text: en ? 'Clear' : '清晰', selected: !sess.quality || sess.quality === 'medium' }),
    h('option', { value: 'high', text: en ? 'HD' : '高清', selected: sess.quality === 'high' }),
  );

  // D-03: 3-button takeover controls with clear semantics
  const isHuman = sess.owner === 'human';
  const resetIdleTimer = () => {
    if (browserIdleTimer) clearTimeout(browserIdleTimer);
    if (sess.owner === 'human') {
      browserIdleTimer = setTimeout(async () => {
        try {
          await api.closeSession(sess.sessionId, sess.token);
          handleBrowserReclaimed(sess.sessionId);
        } catch { /* ignore */ }
      }, 20 * 60 * 1000);
    }
  };

  const controlActions = isHuman
    ? [
        h(
          'button',
          {
            class: 'btn btn-primary btn-sm',
            onClick: async () => {
              try {
                captureBrowserMilestone(sess, en ? 'After human takeover' : '人工接管后');
                const ctrlRes = await api.setControl(sess.sessionId, 'agent', 'user_handback_sync', sess.token);
                sess.owner = 'agent';
                syncSessionStreamState(sess, ctrlRes);
                sess.pausedHidden = false;
                if (browserIdleTimer) clearTimeout(browserIdleTimer);
                toast(en ? 'Synced latest page & handed back to MioAgent' : '已同步最新页面并交还助手继续执行');
                renderBrowserStageOnly();
              } catch (err) { toast(describeApiError(err), true); }
            },
          },
          en ? 'Continue Task' : '继续执行',
        ),
        h(
          'button',
          {
            class: 'btn btn-danger btn-sm',
            onClick: async () => {
              try {
                if (state.running) await cancelRunningTask();
                await api.closeSession(sess.sessionId, sess.token);
                state.browserSession = null;
                if (browserIdleTimer) clearTimeout(browserIdleTimer);
                toast(en ? 'Task stopped & browser released' : '已停止任务并释放浏览器');
                renderBrowserStageOnly();
              } catch (err) { toast(describeApiError(err), true); }
            },
          },
          en ? 'Stop Task' : '停止任务',
        ),
        h(
          'button',
          {
            class: 'btn btn-sm',
            onClick: () => {
              sess.pausedHidden = true;
              resetIdleTimer();
              state.inspectorOpen = false;
              renderInspector();
              renderTopbar();
              renderBrowserStageOnly();
            },
          },
          en ? 'Pause & Collapse' : '暂停并收起',
        ),
      ]
    : [
        h(
          'button',
          {
            class: 'btn btn-primary btn-sm',
            onClick: async () => {
              try {
                const ctrlRes = await api.setControl(sess.sessionId, 'human', 'user_takeover', sess.token);
                sess.owner = 'human';
                syncSessionStreamState(sess, ctrlRes);
                sess.pausedHidden = false;
                resetIdleTimer();
                toast(en ? 'You now control the browser (Agent paused)' : '已接管浏览器（助手操作已互斥锁定）');
                renderBrowserStageOnly();
              } catch (err) { toast(describeApiError(err), true); }
            },
          },
          icon('hand', 13),
          en ? 'Take Control' : '人工接管',
        ),
        h(
          'button',
          {
            class: 'btn btn-sm',
            onClick: () => {
              state.inspectorOpen = false;
              renderInspector();
              renderTopbar();
            },
          },
          en ? 'Collapse View' : '收起画面',
        ),
        h(
          'button',
          {
            class: 'btn btn-sm',
            title: t('closeBrowser'),
            onClick: async () => {
              try {
                captureBrowserMilestone(sess, en ? 'Final view' : '最终画面');
                await api.closeSession(sess.sessionId, sess.token);
              } catch { /* ignore */ }
              state.browserSession = null;
              detachMirrorSocket();
              renderBrowserStageOnly();
              renderInspector();
            },
          },
          icon('x', 13),
        ),
      ];

  const canvas = h('canvas', {
    class: `browser-canvas ${isHuman ? 'interactive' : ''}`,
    tabindex: '0',
  });
  browserCanvasEl = canvas;
  if (lastBrowserFrameBlob && lastBrowserFrameSessionId === sess.sessionId) {
    drawBrowserJpeg(lastBrowserFrameBlob, sess.sessionId);
  }
  if (sess.sessionId && sess.token) {
    fetch(`/api/mirror/sessions/${encodeURIComponent(sess.sessionId)}/frame?token=${encodeURIComponent(sess.token)}&t=${Date.now()}`)
      .then((r) => (r.status === 200 ? r.blob() : null))
      .then((b) => { if (b && b.size > 0) drawBrowserJpeg(b, sess.sessionId); })
      .catch(() => {});
  }

  canvas.addEventListener('mousedown', (e) => {
    if (sess.owner !== 'human') return;
    resetIdleTimer();
    canvas.focus();
    const pt = mapCanvasPoint(canvas, e.clientX, e.clientY, sess);
    sendBrowserInput(sess, { type: 'mouse', event: 'mousePressed', x: pt.x, y: pt.y, button: e.button === 2 ? 'right' : 'left', clickCount: 1 });
  });
  canvas.addEventListener('mouseup', (e) => {
    if (sess.owner !== 'human') return;
    const pt = mapCanvasPoint(canvas, e.clientX, e.clientY, sess);
    sendBrowserInput(sess, { type: 'mouse', event: 'mouseReleased', x: pt.x, y: pt.y, button: e.button === 2 ? 'right' : 'left', clickCount: 1 });
  });
  canvas.addEventListener('wheel', (e) => {
    if (sess.owner !== 'human') return;
    e.preventDefault();
    resetIdleTimer();
    const pt = mapCanvasPoint(canvas, e.clientX, e.clientY, sess);
    sendBrowserInput(sess, { type: 'scroll', x: pt.x, y: pt.y, deltaX: e.deltaX, deltaY: e.deltaY });
  }, { passive: false });
  canvas.addEventListener('keydown', (e) => {
    if (sess.owner !== 'human') return;
    resetIdleTimer();
    if (e.key === 'Tab') e.preventDefault();
    if (e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) {
      sendBrowserInput(sess, { type: 'text', text: e.key });
      return;
    }
    sendBrowserInput(sess, { type: 'key', event: 'keyDown', key: e.key, code: e.code });
    sendBrowserInput(sess, { type: 'key', event: 'keyUp', key: e.key, code: e.code });
  });

  const toolbar = h(
    'div',
    { class: 'browser-control-bar' },
    h(
      'div',
      { class: 'browser-status-left' },
      h('span', { class: `tag ${isHuman ? 'warn' : 'ok'}`, text: isHuman ? (en ? 'Human Control' : '人工接管中') : (en ? 'Agent Live' : '助手实时浏览') }),
      qualSel,
    ),
    h('div', { class: 'browser-status-right' }, ...controlActions),
  );

  if (sess.streamMode === 'vnc' || sess.vncWsPath) {
    const vncActions = buildBrowserControlButtons(sess, { inModal: false });
    const vncToolbar = h(
      'div',
      { class: 'browser-control-bar vnc-control-bar' },
      h(
        'div',
        { class: 'browser-status-left' },
        h('span', { class: `tag ${isHuman ? 'warn' : 'ok'}`, text: isHuman ? (en ? 'Remote Chrome · Interactive' : '远程浏览器 · 人工接管中') : (en ? 'Remote Chrome · Live View' : '远程浏览器 · 实时画面') }),
      ),
      h('div', { class: 'browser-status-right' }, ...vncActions),
    );
    if (state.browserExpanded) {
      const placeholder = h(
        'div',
        { class: 'browser-expanded-placeholder' },
        icon('monitor', 22),
        h('div', { text: en ? 'Viewing Remote Chrome in expanded window' : '远程 Chrome 已在居中大窗口中展开' }),
        h(
          'button',
          {
            class: 'btn btn-sm',
            onClick: () => {
              state.browserExpanded = false;
              renderRemoteBrowserModal();
              renderInspector();
            },
          },
          en ? 'Dock back to sidebar' : '缩小回侧边栏',
        ),
      );
      wrap.append(vncToolbar, placeholder);
      renderRemoteBrowserModal();
    } else {
      closeRemoteBrowserModalDom();
      const vncViewport = h('div', { class: `browser-viewport-box vnc-viewport-box ${isHuman ? 'interactive' : ''}` });
      mountVncViewport(vncViewport, sess);
      const humanBar = buildHumanStreamControls(sess, { inModal: false });
      wrap.append(vncToolbar, ...(humanBar ? [humanBar] : []), vncViewport);
    }
  } else {
    const viewport = h('div', { class: 'browser-viewport-box' }, canvas);
    const humanBar = buildHumanStreamControls(sess, { inModal: false });
    wrap.append(tabsBar, toolbar, ...(humanBar ? [humanBar] : []), viewport);
  }

  if (shots.length) {
    wrap.append(
      h('div', { class: 'nav-section-label', style: { marginTop: '8px' }, text: en ? `Key Snapshots (${shots.length})` : `关键节点截图 (${shots.length})` }),
      h(
        'div',
        { class: 'browser-shot-strip' },
        ...shots.map((sh) =>
          h(
            'div',
            {
              class: 'browser-shot-thumb',
              onClick: () => openModal(sh.label || 'Snapshot', h('img', { src: sh.dataUrl, style: { width: '100%', borderRadius: '8px' } }), { wide: true }),
            },
            h('img', { src: sh.dataUrl, alt: sh.label }),
            h('span', { class: 'browser-shot-caption', text: sh.label }),
          ),
        ),
      ),
    );
  }
  return wrap;
}


let remoteBrowserModalEl = null;

function closeRemoteBrowserModalDom() {
  if (remoteBrowserModalEl) {
    remoteBrowserModalEl.remove();
    remoteBrowserModalEl = null;
  }
}

function renderV4BrowserModal() {
  const sess = state.browserSession;
  if (!sess || sess.streamMode !== 'v4-desktop' || !sess.viewerPath || !state.browserExpanded) {
    closeRemoteBrowserModalDom();
    return;
  }
  const en = state.lang === 'en';
  const tw = state.lang === 'zh-TW';
  const qs = `lang=${encodeURIComponent(state.lang || 'zh-CN')}&theme=${encodeURIComponent(state.theme || 'day')}&embed=1`;
  const embedSrc = `${sess.viewerPath}?${qs}`;

  const dockBack = () => {
    state.browserExpanded = false;
    state.inspectorOpen = true;
    state.inspectorTab = 'browser';
    closeRemoteBrowserModalDom();
    renderInspector();
    renderBrowserStageOnly();
    renderTopbar();
  };

  const closeSession = async () => {
    const sid = sess.sessionId;
    state.browserSession = null;
    state.browserExpanded = false;
    closeRemoteBrowserModalDom();
    mountedBrowserFrame.sessionId = '';
    mountedBrowserFrame.expanded = false;
    mountedBrowserFrame.embedSrc = '';
    mountedBrowserFrame.node = null;
    if (browserPaneHostEl) browserPaneHostEl.textContent = '';
    renderInspector();
    if (state.view === 'chat') { renderBrowserStageOnly(); renderChatMessagesOnly(); }
    renderTopbar();
    try { await fetch(`/api/v4/browser/sessions/${encodeURIComponent(sid)}`, { method: 'DELETE', credentials: 'same-origin' }); } catch {}
    toast(en ? 'Browser released.' : (tw ? '已釋放瀏覽器' : '已释放浏览器'));
  };

  closeRemoteBrowserModalDom();
  const backdrop = h('div', {
    class: 'remote-browser-backdrop',
    onClick: (e) => { if (e.target === backdrop) dockBack(); },
  });
  const header = h(
    'div',
    { class: 'v4-browser-modal-head' },
    h(
      'div',
      { class: 'v4-browser-modal-left' },
      h('span', { class: 'list-row-title', text: en ? 'Cloud Browser' : (tw ? '雲端瀏覽器' : '云端浏览器') }),
      h('span', { class: 'status-pill online' }, h('span', { class: 'status-dot' }), en ? 'Live' : '实时画面'),
    ),
    h(
      'div',
      { style: { display: 'flex', gap: '8px', alignItems: 'center' } },
      h('button', { class: 'btn btn-sm btn-danger', type: 'button', onClick: () => { void closeSession(); } }, en ? 'Release' : (tw ? '釋放' : '释放')),
      h('button', { class: 'btn btn-sm', type: 'button', onClick: dockBack }, en ? 'Exit Browser' : (tw ? '退出瀏覽器' : '退出浏览器')),
    ),
  );
  const body = h(
    'div',
    { class: 'v4-browser-modal-body' },
    h('iframe', { src: embedSrc, title: en ? 'Cloud Browser' : '云端浏览器', class: 'v4-browser-modal-iframe' }),
  );
  const dialog = h('div', { class: 'v4-browser-modal' }, header, body);
  backdrop.append(dialog);
  document.body.append(backdrop);
  remoteBrowserModalEl = backdrop;
}

function buildBrowserControlButtons(sess, { inModal = false } = {}) {
  const en = state.lang === 'en';
  const isHuman = sess.owner === 'human';
  const doHandback = async () => {
    try {
      await captureBrowserMilestone(sess, en ? 'After takeover' : '人工接管后');
      const ctrlRes = await api.setControl(sess.sessionId, 'agent', 'user_handback', sess.token);
      sess.owner = 'agent';
      syncSessionStreamState(sess, ctrlRes);
      sess.pausedHidden = false;
      if (browserIdleTimer) clearTimeout(browserIdleTimer);
      toast(en ? 'Control returned to Agent' : '已归还接管权，助手继续执行');
      renderBrowserStageOnly();
      renderInspector();
      renderRemoteBrowserModal();
    } catch (err) { toast(describeApiError(err), true); }
  };
  const doStop = async () => {
    try {
      await captureBrowserMilestone(sess, en ? 'Final view' : '最终画面');
      if (state.running) await cancelRunningTask();
      await api.closeSession(sess.sessionId, sess.token);
      state.browserSession = null;
      state.browserExpanded = false;
      if (browserIdleTimer) clearTimeout(browserIdleTimer);
      detachMirrorSocket();
      closeRemoteBrowserModalDom();
      toast(en ? 'Task stopped & browser released' : '已停止任务并关闭浏览器');
      renderBrowserStageOnly();
      renderInspector();
      renderTopbar();
    } catch (err) { toast(describeApiError(err), true); }
  };
  const doTakeover = async () => {
    try {
      const ctrlRes = await api.setControl(sess.sessionId, 'human', 'user_takeover', sess.token);
      sess.owner = 'human';
      syncSessionStreamState(sess, ctrlRes);
      sess.pausedHidden = false;
      state.browserExpanded = true;
      toast(en ? 'You now control the browser (Agent paused)' : '已接管浏览器，已为你放大窗口');
      renderBrowserStageOnly();
      renderInspector();
      renderRemoteBrowserModal();
    } catch (err) { toast(describeApiError(err), true); }
  };
  const doToggleExpand = () => {
    state.browserExpanded = !state.browserExpanded;
    if (!state.browserExpanded) {
      state.inspectorOpen = true;
      state.inspectorTab = 'browser';
    }
    renderRemoteBrowserModal();
    renderInspector();
    renderBrowserStageOnly();
    renderTopbar();
  };
  const doPauseCollapse = () => {
    sess.pausedHidden = true;
    state.browserExpanded = false;
    state.inspectorOpen = false;
    closeRemoteBrowserModalDom();
    renderInspector();
    renderTopbar();
    renderBrowserStageOnly();
  };

  if (isHuman) {
    return [
      h('button', { class: 'btn btn-primary btn-sm', onClick: doHandback }, en ? 'Return Control' : '归还接管权'),
      h(
        'button',
        { class: 'btn btn-sm', onClick: doToggleExpand },
        inModal ? (en ? 'Dock to Sidebar' : '缩小回侧边栏') : (en ? 'Expand Window' : '放大弹窗'),
      ),
      h('button', { class: 'btn btn-danger btn-sm', onClick: doStop }, en ? 'Stop & Exit' : '停止并退出'),
      h('button', { class: 'btn btn-sm', onClick: doPauseCollapse }, en ? 'Pause & Hide' : '暂停并收起'),
    ];
  }
  return [
    h('button', { class: 'btn btn-primary btn-sm', onClick: doTakeover }, icon('hand', 13), en ? 'Take Control' : '人工接管'),
    h(
      'button',
      { class: 'btn btn-sm', onClick: doToggleExpand },
      inModal ? (en ? 'Dock to Sidebar' : '缩小回侧边栏') : (en ? 'Expand Window' : '放大弹窗'),
    ),
    h('button', { class: 'btn btn-danger btn-sm', onClick: doStop }, en ? 'Stop Task' : '停止任务'),
    !inModal
      ? h(
          'button',
          {
            class: 'btn btn-sm',
            onClick: () => {
              state.inspectorOpen = false;
              renderInspector();
              renderTopbar();
            },
          },
          en ? 'Collapse' : '收起',
        )
      : null,
  ].filter(Boolean);
}

function renderRemoteBrowserModal() {
  const sess = state.browserSession;
  if (!sess || !state.browserExpanded) {
    closeRemoteBrowserModalDom();
    return;
  }
  const en = state.lang === 'en';
  const isHuman = sess.owner === 'human';
  const zoom = Number(state.browserZoom) || 100;

  closeRemoteBrowserModalDom();
  const backdrop = h('div', {
    class: 'remote-browser-backdrop',
    onClick: (e) => {
      if (e.target === backdrop) {
        state.browserExpanded = false;
        state.inspectorOpen = true;
        state.inspectorTab = 'browser';
        renderRemoteBrowserModal();
        renderInspector();
        renderBrowserStageOnly();
      }
    },
  });

  const zoomControls = h(
    'div',
    { class: 'remote-browser-zoom' },
    h(
      'button',
      {
        class: 'btn btn-sm',
        title: en ? 'Zoom out' : '缩小画面',
        onClick: () => {
          state.browserZoom = Math.max(70, zoom - 15);
          renderRemoteBrowserModal();
        },
      },
      '−',
    ),
    h(
      'button',
      {
        class: 'btn btn-sm',
        title: en ? 'Reset zoom' : '适应窗口',
        onClick: () => {
          state.browserZoom = 100;
          renderRemoteBrowserModal();
        },
      },
      zoom === 100 ? (en ? 'Fit' : '适应') : `${zoom}%`,
    ),
    h(
      'button',
      {
        class: 'btn btn-sm',
        title: en ? 'Zoom in' : '放大画面',
        onClick: () => {
          state.browserZoom = Math.min(160, zoom + 15);
          renderRemoteBrowserModal();
        },
      },
      '+',
    ),
  );

  const closeBtn = h(
    'button',
    {
      class: 'btn btn-sm remote-browser-close',
      title: en ? 'Minimize to sidebar' : '退出大窗并缩回侧边栏',
      onClick: () => {
        state.browserExpanded = false;
        state.inspectorOpen = true;
        state.inspectorTab = 'browser';
        renderRemoteBrowserModal();
        renderInspector();
        renderBrowserStageOnly();
      },
    },
    icon('x', 15),
  );

  const header = h(
    'div',
    { class: 'remote-browser-modal-header' },
    h(
      'div',
      { class: 'remote-browser-modal-title' },
      icon('monitor', 16),
      h('span', { text: en ? 'Remote Browser' : '远程浏览器' }),
      h('span', {
        class: `tag ${isHuman ? 'warn' : 'ok'}`,
        text: isHuman ? (en ? 'Human Control' : '人工接管中') : (en ? 'Live View' : '实时画面'),
      }),
    ),
    h(
      'div',
      { class: 'remote-browser-modal-actions' },
      zoomControls,
      ...buildBrowserControlButtons(sess, { inModal: true }),
      closeBtn,
    ),
  );

  const viewportWrap = h('div', {
    class: `remote-browser-modal-body ${isHuman ? 'interactive' : ''}`,
  });
  const stage = h('div', {
    class: `browser-viewport-box vnc-viewport-box remote-browser-modal-stage ${isHuman ? 'interactive' : ''}`,
    style: zoom !== 100 ? { width: `${zoom}%`, height: `${zoom}%` } : {},
  });
  mountVncViewport(stage, sess);
  viewportWrap.append(stage);

  const footer = h('div', {
    class: 'remote-browser-modal-footer',
    text: isHuman
      ? (en
          ? 'You are controlling this remote Chrome window directly. Click "Return Control" when done.'
          : '你已接管云端 Chrome，可直接点击原生标签栏、地址栏与网页；完成后点「归还接管权」继续任务。')
      : (en
          ? 'Watching live remote Chrome window. Click "Take Control" to interact directly.'
          : '正在实时观看云端真实 Chrome 窗口；点击「人工接管」即可直接操作页面或新建标签页。'),
  });

  const modalHumanBar = buildHumanStreamControls(sess, { inModal: true });
  const dialog = h('div', { class: `remote-browser-modal ${isHuman ? 'interactive' : ''}` }, header, ...(modalHumanBar ? [modalHumanBar] : []), viewportWrap, footer);
  backdrop.append(dialog);
  document.body.append(backdrop);
  remoteBrowserModalEl = backdrop;
}

function renderBrowserStageOnly() {
  if (browserHostEl) {
    browserHostEl.textContent = '';
    const sess = state.browserSession;
    const th = currentThread();
    const shots = Array.isArray(th?.browserScreenshots) ? th.browserScreenshots : [];
    const en = state.lang === 'en';
    if (sess) {
      if (th && (th.browserBannerDismissed || th.browserReclaimed)) {
        th.browserBannerDismissed = false;
        th.browserReclaimed = false;
      }
      const isPaused = sess.owner === 'human' && sess.pausedHidden;
      const card = h(
        'div',
        {
          class: `browser-inline-card ${isPaused ? 'paused' : ''}`,
          onClick: () => {
            sess.pausedHidden = false;
            state.inspectorOpen = true;
            state.inspectorTab = 'browser';
            renderInspector();
            renderTopbar();
            renderBrowserStageOnly();
          },
        },
        h(
          'div',
          { class: 'browser-inline-card-left' },
          icon('monitor', 16),
          h(
            'div',
            { class: 'browser-inline-meta' },
            h('div', {
              class: 'browser-inline-title',
              text: isPaused
                ? (en ? 'Browser Paused · Waiting for you to continue or stop' : '浏览器已暂停 · 等待你继续或停止')
                : sess.owner === 'human'
                  ? (en ? 'Live Browser · Manual Control' : (state.lang === 'zh-TW' ? '即時瀏覽器 · 手動接管中' : '实时浏览器 · 手动接管中'))
                  : (en ? 'Live Browser · Active' : (state.lang === 'zh-TW' ? '即時瀏覽器 · 執行中' : '实时浏览器 · 运行中')),
            }),
            h('div', {
              class: 'browser-inline-url',
              text: (!sess.url || /^https?:\/\/example\.com\/?$/i.test(String(sess.url).trim()))
                ? (en ? 'Ready in panel' : (state.lang === 'zh-TW' ? '瀏覽器已就緒' : '浏览器已就绪'))
                : sess.url,
            }),
          ),
        ),
        h(
          'span',
          { class: 'btn btn-sm' },
          state.inspectorOpen && state.inspectorTab === 'browser'
            ? (en ? 'Viewing in Panel' : '右侧展开中')
            : (en ? 'Open Panel' : '展开实时画面'),
        ),
      );
      browserHostEl.append(card);
    } else if (!th?.browserBannerDismissed && (shots.length || th?.browserReclaimed)) {
      const last = shots.length ? shots[shots.length - 1] : null;
      const isReclaimed = Boolean(th?.browserReclaimed);
      const titleText = last
        ? (isReclaimed
            ? (en ? `Browser Reclaimed (${shots.length} snapshots saved)` : `云端浏览器已回收（保留 ${shots.length} 张关键截图）`)
            : (en ? `Browser Task Completed (${shots.length} snapshots)` : `浏览器任务已完成（保留 ${shots.length} 张关键截图）`))
        : (en ? 'Cloud Browser Session Reclaimed' : '云端浏览器会话已自动回收');
      const subText = last
        ? (last.url || last.label || '')
        : (en ? 'Idle browser resources were released. Click + to start a new session.' : '闲置浏览器资源已释放，可点击左下角 + 重新启动。');
      const dismissBtn = h(
        'button',
        {
          type: 'button',
          class: 'icon-btn browser-inline-dismiss',
          title: en ? 'Dismiss banner' : '关闭提示条',
          'aria-label': en ? 'Dismiss banner' : '关闭提示条',
          onClick: (e) => {
            e.stopPropagation();
            if (th) {
              th.browserBannerDismissed = true;
              th.browserReclaimed = false;
              saveThreads();
            }
            renderBrowserStageOnly();
          },
        },
        icon('x', 14),
      );
      browserHostEl.append(
        h(
          'div',
          {
            class: `browser-inline-card ${isReclaimed ? 'reclaimed' : 'snapshot-only'}`,
            onClick: () => {
              if (!last) return;
              state.inspectorOpen = true;
              state.inspectorTab = 'browser';
              renderInspector();
              renderTopbar();
            },
          },
          last
            ? h('img', { class: 'browser-inline-thumb', src: last.dataUrl, alt: 'Snapshot' })
            : icon('monitor', 16),
          h(
            'div',
            { class: 'browser-inline-meta' },
            h('div', { class: 'browser-inline-title', text: titleText }),
            h('div', { class: 'browser-inline-url', text: subText }),
          ),
          h(
            'div',
            { class: 'browser-inline-actions' },
            last ? h('span', { class: 'btn btn-sm', text: en ? 'Review' : '回看截图' }) : null,
            dismissBtn,
          ),
        ),
      );
    }
  }
  if (state.inspectorOpen && state.inspectorTab === 'browser') {
    renderInspector();
  }
}
let personaPopOpen = false;
let personaOutsideBound = false;

function renderComposerPersona() {
  if (!composerPersonaEl) return;
  composerPersonaEl.textContent = '';
  if (!state.pendingNewChat) {
    personaPopOpen = false;
    composerPersonaEl.classList.add('hidden');
    return;
  }
  composerPersonaEl.classList.remove('hidden');
  const enC = state.lang === 'en';
  const list = Array.isArray(state.personas) ? state.personas : [];
  const options = [
    { id: '', label: enC ? 'Default Persona' : '默认人格' },
    ...list.map((p) => ({
      id: String(p.id || p.personaId || ''),
      label: String(p.name || p.title || p.id || ''),
    })).filter((p) => p.id),
  ];
  const curId = String(state.pendingNewChat.personaId ?? '');
  const curOpt = options.find((o) => o.id === curId) || options[0];

  const popEl = h('div', { class: `model-effort-popover persona-popover ${personaPopOpen ? '' : 'hidden'}` });
  popEl.append(h('div', { class: 'model-pop-heading', text: enC ? 'Persona' : '选择人格' }));
  for (const opt of options) {
    const active = opt.id === curOpt.id;
    popEl.append(
      h(
        'button',
        {
          type: 'button',
          class: `model-pop-item ${active ? 'active' : ''}`,
          onClick: (e) => {
            e.stopPropagation();
            if (state.pendingNewChat) state.pendingNewChat.personaId = opt.id;
            state.activePersonaId = opt.id;
            personaPopOpen = false;
            renderComposerPersona();
          },
        },
        h('span', { text: opt.label }),
        active ? h('span', { class: 'model-pop-check', text: '✓' }) : null,
      ),
    );
  }

  const triggerEl = h(
    'button',
    {
      type: 'button',
      class: 'model-effort-trigger composer-persona-trigger',
      'aria-label': enC ? 'Session persona' : '绑定会话人格',
      title: enC ? 'Persona for this independent session' : '为此独立会话绑定人格',
      onClick: (e) => {
        e.stopPropagation();
        personaPopOpen = !personaPopOpen;
        renderComposerPersona();
      },
    },
    icon('sparkles', 13),
    h('span', { class: 'model-trigger-name', text: curOpt.label }),
    icon('chevronRight', 12),
  );

  composerPersonaEl.append(popEl, triggerEl);

  if (!personaOutsideBound) {
    personaOutsideBound = true;
    document.addEventListener('click', (ev) => {
      if (!personaPopOpen) return;
      if (composerPersonaEl && !composerPersonaEl.contains(ev.target)) {
        personaPopOpen = false;
        renderComposerPersona();
      }
    });
  }
}

function renderAttachments() {
  if (!attachmentsEl) return;
  attachmentsEl.textContent = '';
  for (const a of state.attachments) {
    const isImg = Boolean(a.isImage && a.previewUrl);
    const labelText = a.uploading ? `${a.name} · ${Math.max(0, Math.min(100, Number(a.percent) || 0))}%` : a.name;
    attachmentsEl.append(
      h(
        'span',
        { class: `attachment-chip ${isImg ? 'is-image' : ''} ${a.uploading ? 'is-uploading' : ''}`, title: a.name },
        isImg
          ? h('img', { class: 'attachment-thumb', src: a.previewUrl, alt: a.name })
          : icon('paperclip', 12),
        h('span', { class: 'attachment-name', text: labelText }),
        h(
          'button',
          {
            type: 'button',
            class: 'icon-btn',
            title: a.uploading ? (state.lang === 'en' ? 'Cancel upload' : '取消上传') : (state.lang === 'en' ? 'Remove' : '移除'),
            style: { width: '16px', height: '16px' },
            onClick: () => {
              if (a.uploading && a.abortCtrl) {
                try { a.abortCtrl.abort(); } catch {}
              }
              if (a.previewUrl && a.previewUrl.startsWith('blob:')) {
                try { URL.revokeObjectURL(a.previewUrl); } catch {}
              }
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

function forkThreadFromMessage(msgId) {
  const th = currentThread();
  const idx = th.messages.findIndex((m) => m.id === msgId);
  if (idx < 0) return;
  const clonedMsgs = th.messages.slice(0, idx + 1).map((m) => ({ ...m }));
  const newId = identity.newConversation();
  const forkTitle = `${th.title || t('untitledChat')} · ${state.lang === 'en' ? 'Fork' : '分支'}`;
  const forked = {
    id: newId,
    title: forkTitle,
    messages: clonedMsgs,
    updatedAt: Date.now(),
  };
  state.threads.unshift(forked);
  state.activeThreadId = newId;
  saveThreads();
  setView('chat');
  renderSidebar();
  toast(state.lang === 'en' ? 'Branched into a new session' : '已分支到新会话');
  fetch(`/api/mirror/conversations/${encodeURIComponent(th.id)}/fork`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    credentials: 'same-origin',
    body: JSON.stringify({ messageId: msgId, newConversationId: newId, title: forkTitle }),
  }).catch(() => {});
}

let chatAutoScrollPinned = true;

function buildUserBubbleContent(text, mentions) {
  const src = String(text || '');
  if (!src.includes('@')) return [document.createTextNode(src)];
  const tierMap = new Map();
  const register = (name, tier) => {
    const clean = String(name || '').trim();
    if (!clean) return;
    if (!tierMap.has(clean)) tierMap.set(clean, tier || 'user');
  };
  if (Array.isArray(mentions)) {
    for (const m of mentions) {
      if (m && m.name) register(m.name, m.tier === 'doc' ? 'doc' : (m.tier === 'system' ? 'system' : (m.tier === 'platform' ? 'platform' : 'user')));
    }
  }
  const builtins = [
    '公共联网检索沙盒',
    '云端原生浏览器沙盒 (v4)',
    '工作区文档与记忆助手',
    '脚本 / Linux 沙盒',
    '平台用户设置助手',
  ];
  for (const b of builtins) register(b, 'system');
  register('DeepWiki 开源文档', 'platform');
  if (Array.isArray(state.connectors)) {
    for (const c of state.connectors) {
      if (!c) continue;
      const tier = c.tier === 'system' || c.readonly ? 'system' : (c.tier === 'platform' ? 'platform' : 'user');
      register(c.name || c.title || c.slug, tier);
    }
  }
  const names = Array.from(tierMap.keys()).sort((a, b) => b.length - a.length);
  if (!names.length) return [document.createTextNode(src)];

  const nodes = [];
  let cursor = 0;
  let plainStart = 0;
  while (cursor < src.length) {
    const atIdx = src.indexOf('@', cursor);
    if (atIdx < 0) break;
    let matched = '';
    for (const nm of names) {
      if (src.startsWith(nm, atIdx + 1)) {
        const end = atIdx + 1 + nm.length;
        const nextCh = src[end] || '';
        if (!nextCh || /[\s,，。；;：:！!？?、)）\]】]/.test(nextCh)) {
          matched = nm;
          break;
        }
      }
    }
    if (!matched) {
      cursor = atIdx + 1;
      continue;
    }
    if (atIdx > plainStart) nodes.push(document.createTextNode(src.slice(plainStart, atIdx)));
    const tier = tierMap.get(matched) || 'user';
    nodes.push(h('span', { class: `at-pill user-msg-at-pill tier-${tier}`, text: `@${matched}` }));
    cursor = atIdx + 1 + matched.length;
    plainStart = cursor;
  }
  if (plainStart < src.length) nodes.push(document.createTextNode(src.slice(plainStart)));
  return nodes.length ? nodes : [document.createTextNode(src)];
}

function renderChatMessagesOnly({ forceScroll = false } = {}) {
  renderComposerPersona();
  if (!chatColumnEl) return;
  const prevScrollTop = chatStageEl ? chatStageEl.scrollTop : 0;
  const wasNearBottom = !chatStageEl || (chatStageEl.scrollHeight - chatStageEl.scrollTop - chatStageEl.clientHeight) < 72;
  chatColumnEl.textContent = '';
  const th = currentThread();
  const rt = getRuntime(th.id);
  const hasMessages = th.messages.length > 0;

  if (!hasMessages) {
    const cards = Array.isArray(state.welcomeCards) && state.welcomeCards.length
      ? state.welcomeCards
      : [
          { icon: 'film', title: t('card1Title'), prompt: t('card1Prompt') },
          { icon: 'utensils', title: t('card2Title'), prompt: t('card2Prompt') },
          { icon: 'building', title: t('card3Title'), prompt: t('card3Prompt') },
        ];
    renderComposerPersona();
    chatColumnEl.append(
      h(
        'div',
        { class: 'hero' },
        h('h1', { class: 'hero-title', text: state.theme === 'dark' ? t('heroTitleNight') : t('heroTitleDay') }),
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
                    composerInputEl.textContent = c.prompt;
                    if ('value' in composerInputEl) composerInputEl.value = c.prompt;
                    composerInputEl.focus();
                  }
                },
              },
              h('span', { class: 'prompt-card-icon' }, icon(c.icon || 'sparkles', 16)),
              h('div', { class: 'prompt-card-title', text: c.title }),
            ),
          ),
        ),
      ),
    );
  } else {
    let prevMsgTs = 0;
    const lastAgentIdx = (() => {
      for (let idx = th.messages.length - 1; idx >= 0; idx--) {
        if (th.messages[idx].role !== 'user') return idx;
      }
      return -1;
    })();
    for (let msgIdx = 0; msgIdx < th.messages.length; msgIdx++) {
      const m = th.messages[msgIdx];
      if (m.ts && (!prevMsgTs || m.ts - prevMsgTs > 10 * 60 * 1000)) {
        chatColumnEl.append(h('div', { class: 'msg-time-divider' }, h('span', { text: formatTimeGroupLabel(m.ts) })));
      }
      if (m.ts) prevMsgTs = m.ts;
      if (m.role === 'user') {
        const enU = state.lang === 'en';
        let uMoreOpen = false;
        const uRow = h('div', { class: 'msg-row user' });
        const uMorePop = h(
          'div',
          { class: 'msg-more-pop hidden' },
          h('span', { class: 'msg-more-label', text: enU ? 'Sent' : '发送时间' }),
          h('span', { text: m.ts ? formatMsgFullTime(m.ts) : '' }),
        );
        const uMoreBtn = m.ts
          ? h('button', {
              class: 'msg-action-btn msg-more-icon',
              type: 'button',
              title: enU ? 'Message details' : '查看发送时间',
              text: '⋯',
              onClick: (ev) => {
                ev.stopPropagation();
                uMoreOpen = !uMoreOpen;
                uMorePop.classList.toggle('hidden', !uMoreOpen);
                uRow.classList.toggle('more-open', uMoreOpen);
              },
            })
          : null;
        const uCopyBtn = h(
          'button',
          {
            class: 'msg-action-btn',
            type: 'button',
            title: t('copy'),
            onClick: async () => {
              try {
                await navigator.clipboard.writeText(m.text || '');
                toast(t('copied'));
              } catch { /* ignore */ }
            },
          },
          icon('copy', 12),
        );
        const uActions = h('div', { class: 'user-msg-actions' }, uCopyBtn, uMoreBtn, uMorePop);
        uRow.append(
          h(
            'div',
            { class: 'user-msg-stack' },
            h('div', { class: 'msg-bubble' }, ...buildUserBubbleContent(m.text || '', m.mentions)),
            uActions,
          ),
        );
        chatColumnEl.append(uRow);
      } else {
        const bubble = h('div', { class: 'msg-bubble' });
        const enMsg = state.lang === 'en';
        let moreOpen = false;
        const msgRowEl = h('div', { class: 'msg-row agent' });
        const morePop = h(
          'div',
          { class: 'msg-more-pop msg-more-pop-up hidden' },
          h(
            'div',
            { class: 'msg-more-time-row' },
            h('span', { class: 'msg-more-label', text: enMsg ? 'Time' : '回复时间' }),
            h('span', { text: m.ts ? formatMsgFullTime(m.ts) : '' }),
          ),
        );
        const closeMorePop = () => {
          moreOpen = false;
          morePop.classList.add('hidden');
          msgRowEl.classList.remove('more-open');
        };
        const moreWrap = m.ts
          ? h(
              'span',
              { class: 'msg-more-wrap' },
              h('button', {
                class: 'msg-action-btn msg-more-icon',
                type: 'button',
                title: enMsg ? 'Message details' : '查看回复时间',
                text: '⋯',
                onClick: (ev) => {
                  ev.stopPropagation();
                  const next = !moreOpen;
                  document.querySelectorAll('.msg-more-pop:not(.hidden)').forEach((el) => el.classList.add('hidden'));
                  document.querySelectorAll('.msg-row.more-open').forEach((el) => el.classList.remove('more-open'));
                  moreOpen = next;
                  morePop.classList.toggle('hidden', !moreOpen);
                  msgRowEl.classList.toggle('more-open', moreOpen);
                },
              }),
              morePop,
            )
          : null;
        bubble.append(
          h(
            'div',
            { class: 'msg-meta' },
            h('span', { class: 'msg-author', text: 'MioAgent' }),
          ),
        );

        if (m.thinking || (m.steps && m.steps.length)) {
          const en = state.lang === 'en';
          const allSteps = Array.isArray(m.steps) ? m.steps : [];
          // Keep subagent internal steps inside the Dynamic Task Detail Modal, not polluting main agent's step list
          const rawSteps = allSteps.filter((st) => st && !st.isSubagent);
          // Group consecutive high-noise browser operations into a single display group (D-09)
          const groupedSteps = [];
          for (const st of rawSteps) {
            const isBrowserOp = /browser_/i.test(String(st.title || ''));
            const prev = groupedSteps[groupedSteps.length - 1];
            if (isBrowserOp && prev && prev.isBrowserGroup) {
              prev.items.push(st);
            } else if (isBrowserOp) {
              groupedSteps.push({ isBrowserGroup: true, items: [st] });
            } else {
              groupedSteps.push({ isBrowserGroup: false, item: st });
            }
          }

          const boxKey = `${th.id}:${m.id || msgIdx}`;
          let level1Open = expandedThinkingBoxes.has(boxKey);
          const level1Body = h('div', { class: `thinking-level1${level1Open ? '' : ' hidden'}` });

          if (m.thinking) {
            let thinkOpen = expandedThinkingNotes.has(boxKey);
            const thinkDetail = h('pre', { class: `thinking-raw-pre${thinkOpen ? '' : ' hidden'}`, text: sanitizeChatText(m.thinking) });
            level1Body.append(
              h(
                'div',
                {
                  class: 'step-l1-row',
                  onClick: () => {
                    thinkOpen = !thinkOpen;
                    if (thinkOpen) expandedThinkingNotes.add(boxKey);
                    else expandedThinkingNotes.delete(boxKey);
                    thinkDetail.classList.toggle('hidden', !thinkOpen);
                  },
                },
                h('span', { class: 'step-dot done' }),
                h('span', { class: 'step-l1-title', text: en ? 'Reasoning Notes' : '思考过程摘要' }),
                h('span', { class: 'step-l1-hint', text: en ? 'Details' : '展开详情' }),
              ),
              thinkDetail,
            );
          }

          groupedSteps.forEach((g, gIdx) => {
            if (g.isBrowserGroup && g.items.length > 1) {
              const gKey = `${boxKey}:grp:${gIdx}`;
              let grpOpen = expandedStepDetails.has(gKey);
              const grpDetail = h(
                'div',
                { class: `thinking-raw-pre${grpOpen ? '' : ' hidden'}` },
                ...g.items.map((it) =>
                  h('div', { class: 'step-l2-line', text: `• ${humanizeToolAction(it.title)}${it.detail ? ` — ${sanitizeChatText(it.detail).slice(0, 140)}` : ''}` }),
                ),
              );
              level1Body.append(
                h(
                  'div',
                  {
                    class: 'step-l1-row',
                    onClick: () => {
                      grpOpen = !grpOpen;
                      if (grpOpen) expandedStepDetails.add(gKey);
                      else expandedStepDetails.delete(gKey);
                      grpDetail.classList.toggle('hidden', !grpOpen);
                    },
                  },
                  h('span', { class: 'step-dot done' }),
                  h('span', { class: 'step-l1-title', text: en ? `Browser actions (${g.items.length} steps)` : `浏览器连续操作（${g.items.length} 步）` }),
                  h('span', { class: 'step-l1-hint', text: en ? 'Expand' : '查看步骤' }),
                ),
                grpDetail,
              );
            } else {
              const st = g.isBrowserGroup ? g.items[0] : g.item;
              const sKey = `${boxKey}:${st.stepId || gIdx}`;
              let l2Open = expandedStepDetails.has(sKey);
              const cleanDet = formatStepDetail(st.humanDetail || st.detail || '');
              const l2Detail = cleanDet ? h('pre', { class: `thinking-raw-pre${l2Open ? '' : ' hidden'}`, text: cleanDet }) : null;
              level1Body.append(
                h(
                  'div',
                  {
                    class: `step-l1-row ${st.status || ''}`,
                    onClick: () => {
                      if (!l2Detail) return;
                      l2Open = !l2Open;
                      if (l2Open) expandedStepDetails.add(sKey);
                      else expandedStepDetails.delete(sKey);
                      l2Detail.classList.toggle('hidden', !l2Open);
                    },
                  },
                  h('span', { class: `step-dot ${st.status || 'done'}` }),
                  h('span', { class: 'step-l1-title', text: st.humanTitle || humanizeToolAction(st.title) }),
                  cleanDet ? h('span', { class: 'step-l1-hint', text: en ? 'Details' : '详情' }) : null,
                ),
                l2Detail,
              );
            }
          });

          const stepCount = rawSteps.length;
          const isStreamingThis = Boolean(rt.running && msgIdx === th.messages.length - 1 && !m.wakeup);
          const summaryLabel = isStreamingThis
            ? (stepCount
                ? (en ? `Working · ${stepCount} steps` : `执行中 · ${stepCount} 个步骤`)
                : (en ? 'Thinking...' : '正在思考…'))
            : (stepCount
                ? (en ? `Completed · ${stepCount} steps` : `已完成 · ${stepCount} 个步骤`)
                : (en ? 'Thinking process' : '已完成思考'));
          const toggleBtn = h(
            'button',
            {
              class: `thinking-toggle${level1Open ? ' open' : ''}`,
              type: 'button',
              onClick: () => {
                level1Open = !level1Open;
                if (level1Open) expandedThinkingBoxes.add(boxKey);
                else expandedThinkingBoxes.delete(boxKey);
                level1Body.classList.toggle('hidden', !level1Open);
                toggleBtn.classList.toggle('open', level1Open);
              },
            },
            h('span', { class: 'thinking-chevron' }, icon('chevronRight', 13)),
            h('span', { text: summaryLabel }),
          );
          bubble.append(h('div', { class: 'thinking-box' }, toggleBtn, level1Body));
        }

        if (m.isError) {
          const callout = h('div', { class: 'msg-error-callout' });
          callout.append(renderMarkdown(sanitizeChatText(m.text || '')));
          enhanceRawLinks(callout);
          const retryIdx = th.messages.findIndex((x) => x.id === m.id);
          let prevUserIdx = -1;
          for (let i = retryIdx - 1; i >= 0; i -= 1) {
            if (th.messages[i] && th.messages[i].role === 'user' && String(th.messages[i].text || '').trim()) {
              prevUserIdx = i;
              break;
            }
          }
          if (prevUserIdx >= 0) {
            const retryText = String(th.messages[prevUserIdx].text || '');
            callout.append(
              h(
                'div',
                { class: 'msg-error-retry-row' },
                h(
                  'button',
                  {
                    type: 'button',
                    class: 'btn btn-sm btn-primary',
                    onClick: () => {
                      if (getRuntime(th.id).running) return;
                      const errId = m.id;
                      const userId = th.messages[prevUserIdx]?.id;
                      th.messages = th.messages.filter((x) => x.id !== errId && x.id !== userId);
                      saveThreads();
                      void sendPrompt(retryText);
                    },
                  },
                  icon('refresh', 12),
                  state.lang === 'en' ? 'Retry' : (state.lang === 'zh-TW' ? '重試' : '重试'),
                ),
              ),
            );
          }
          bubble.append(callout);
        } else {
          bubble.append(renderMarkdown(sanitizeChatText(m.text || '')));
          enhanceRawLinks(bubble);
        }
        if (false) {
        }

        if (Array.isArray(m.artifacts) && m.artifacts.length) {
          bubble.append(
            h(
              'div',
              { class: 'msg-artifacts-row' },
              ...m.artifacts.map((art) =>
                h(
                  'a',
                  {
                    class: 'artifact-chip',
                    href: art.downloadUrl || `/api/mirror/files/download?scope=${encodeURIComponent(art.scope || 'temp')}&path=${encodeURIComponent(art.path || '')}`,
                    target: '_blank',
                    rel: 'noopener',
                  },
                  icon('fileText', 13),
                  h('span', { text: art.name || art.path }),
                ),
              ),
            ),
          );
        }

        const msgHash = m.hash || shortHashId(`${th.id}:${m.id}`);
        if (morePop && !morePop.dataset.hashAdded) {
          morePop.dataset.hashAdded = '1';
          morePop.append(
            h('button', {
              class: 'msg-action-btn',
              type: 'button',
              style: { marginTop: '2px', width: '100%', boxSizing: 'border-box', justifyContent: 'flex-start', padding: '4px 6px' },
              text: `#${msgHash}`,
              title: state.lang === 'en' ? `Copy message hash #${msgHash}` : `复制消息哈希 #${msgHash}`,
              onClick: async (ev) => {
                ev.stopPropagation();
                closeMorePop();
                try {
                  await navigator.clipboard.writeText(`#${msgHash}`);
                  toast(`#${msgHash} ${t('copied')}`);
                } catch { /* ignore */ }
              },
            }),
          );
        }
        const isStreamingActionsHidden = Boolean(rt.running && msgIdx === th.messages.length - 1 && !m.wakeup);
        if (!isStreamingActionsHidden) bubble.append(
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
                class: 'msg-action-btn',
                title: state.lang === 'en' ? 'Branch into new session' : '分支到新会话',
                onClick: () => forkThreadFromMessage(m.id),
              },
              icon('layers', 12),
              state.lang === 'en' ? 'Fork' : '分支',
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
            moreWrap,
          ),
        );

        // Live-Streaming Terminal Card -> opens right panel Terminal tab immediately while running or after completion
        const termSteps = Array.isArray(m.steps)
          ? m.steps.filter((s) => /bash|script|sandbox_exec|terminal/i.test(String(s.title || '')) || s.stepCategory === 'script' || Boolean(s.scriptCmd))
          : [];
        const thLiveRuns = Array.isArray(state.liveTerminalRuns)
          ? state.liveTerminalRuns.filter((r) => !r.sessionId || r.sessionId === th.id)
          : [];
        const isLatestAgentBubble = (msgIdx === th.messages.length - 1);
        const hasRunningTerm = thLiveRuns.some((r) => r.status === 'running') && isLatestAgentBubble;
        const showTermCard = termSteps.length > 0 || hasRunningTerm;
        if (showTermCard) {
          const enTerm = state.lang === 'en';
          const activeLiveRun = hasRunningTerm ? thLiveRuns.find((r) => r.status === 'running') : null;
          const lastTerm = termSteps[termSteps.length - 1] || null;
          const cmdSrc = activeLiveRun?.cmd || lastTerm?.scriptCmd || '';
          const cmdPreview = String(cmdSrc).split(/\r?\n/).map((ln) => ln.trim()).find(Boolean) || '';
          const subPreview = cmdPreview
            ? cmdPreview.slice(0, 64)
            : (enTerm ? 'Stream live script output in the terminal.' : '打开右侧实时终端查看脚本与持续输出');
          const runCount = Math.max(termSteps.length, thLiveRuns.length);
          const cardTitle = activeLiveRun
            ? (enTerm ? 'Terminal running…' : '终端运行中…')
            : (enTerm ? `Terminal (${runCount})` : `脚本终端（${runCount} 次）`);
          bubble.append(
            h(
              'div',
              {
                class: 'terminal-inline-card',
                onClick: () => {
                  state._terminalFocusSteps = termSteps;
                  state.inspectorOpen = true;
                  state.inspectorTab = 'terminal';
                  renderInspector();
                  renderTopbar();
                },
              },
              h(
                'div',
                { class: 'browser-inline-card-left' },
                activeLiveRun ? h('span', { class: 'live-term-dot is-running' }) : icon('terminal', 15),
                h(
                  'div',
                  { class: 'browser-inline-meta' },
                  h('div', { class: 'browser-inline-title', text: cardTitle }),
                  h('div', { class: 'browser-inline-url', text: subPreview }),
                ),
              ),
              h('span', { class: 'btn btn-sm', text: enTerm ? 'Open Terminal' : '打开终端' }),
            ),
          );
        }

        // Wave 9: Clickable inline document cards when agent creates workspace docs
        if (Array.isArray(m.docCards) && m.docCards.length) {
          const enDoc = state.lang === 'en';
          bubble.append(
            h(
              'div',
              { class: 'inline-doc-cards' },
              ...m.docCards.map((dc) =>
                h(
                  'button',
                  {
                    type: 'button',
                    class: 'inline-doc-card',
                    onClick: () => {
                      state.activeInspectorDoc = { id: dc.id, docId: dc.id, name: dc.title, title: dc.title };
                      state.inspectorOpen = true;
                      state.inspectorTab = 'docs';
                      renderInspector();
                      renderTopbar();
                    },
                  },
                  icon('doc', 15),
                  h('span', { class: 'inline-doc-card-title', text: dc.title || 'document.md' }),
                  h('span', { class: 'inline-doc-card-act', text: enDoc ? 'Open in Docs →' : '在文档面板打开 →' }),
                ),
              ),
            ),
          );
        }

        // QA-36: Clickable follow-up suggestion chips at bottom of latest reply (never on errors or system notices)
        const showChips = readLS('mio_followup_chips', '1') !== '0';
        if (showChips && msgIdx === lastAgentIdx && !state.running && !m.isError && !m.isNotice && m.text) {
          const chips = generateFollowUpSuggestions(m.text);
          if (chips.length) {
            bubble.append(
              h(
                'div',
                { class: 'followup-chips' },
                ...chips.map((q) =>
                  h(
                    'button',
                    {
                      class: 'followup-chip',
                      type: 'button',
                      text: q,
                      onClick: () => void sendPrompt(q),
                    },
                  ),
                ),
              ),
            );
          }
        }
        msgRowEl.append(
          h('img', { class: 'msg-avatar', src: './assets/mio-avatar.svg', alt: 'MioAgent' }),
          bubble,
        );
        chatColumnEl.append(msgRowEl);
      }
    }
  }

  // P3-07 / P3-11 / P5-02: Inline Persisted Approval Cards (read_main_session, exit_plan_mode, schedule_confirm)
  const pendingApprovals = Array.isArray(state.approvals)
    ? state.approvals.filter((a) => a.status === 'pending' && (!a.sessionId || a.sessionId === th.id))
    : [];
  for (const apr of pendingApprovals) {
    const en = state.lang === 'en';
    const metaParts = [];
    if (apr.reason) metaParts.push(`${en ? 'Reason' : '原因'}：${apr.reason}`);
    if (Array.isArray(apr.keywords) && apr.keywords.length) metaParts.push(`${en ? 'Keywords' : '关键字范围'}：${apr.keywords.join(', ')}`);
    if (apr.estimatedTokens) metaParts.push(`${en ? 'Est. Tokens' : '预估 Token'}：~${apr.estimatedTokens}`);
    const isFirstMcp = apr.kind === 'mcp_tool_call' && apr.mcpPolicy === 'first_confirm';
    const allowCategory = Boolean(!isFirstMcp && apr.category && apr.category !== 'sandbox' && apr.allowTurnGrant !== false);
    const catTagText = en ? (apr.categoryLabelEn || apr.category || '') : (apr.categoryLabel || '');
    const resolveCard = async (decision) => {
      try {
        const resp = await fetch(`/api/mirror/approvals/${encodeURIComponent(apr.id)}/resolve`, {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ decision }),
        });
        const data = await resp.json().catch(() => ({}));
        const autoIds = new Set(Array.isArray(data?.autoApprovedIds) ? data.autoApprovedIds : []);
        const isApprove = decision.startsWith('approve');
        state.approvals = (state.approvals || []).map((x) => {
          if (!x) return x;
          if (x.id === apr.id) return { ...x, status: isApprove ? 'approved' : 'rejected' };
          if (autoIds.has(x.id)) return { ...x, status: 'approved' };
          return x;
        });
        if (apr.kind === 'exit_plan_mode' && isApprove) {
          state.planMode = false;
        }
        if (isApprove && apr.kind === 'persona_diff') {
          api.listPersonas().then((pRes) => {
            if (Array.isArray(pRes?.personas)) state.personas = pRes.personas;
            if (pRes?.activePersonaId) state.activePersonaId = pRes.activePersonaId;
          }).catch(() => {});
        }
        renderTopbar();
        renderChatMessagesOnly();
        if (state.inspectorOpen) renderInspector();
        if (decision === 'approve_turn') {
          toast(en ? 'Allowed this category for this session' : `本轮对话已允许「${apr.categoryLabel || '此类操作'}」`);
        } else {
          toast(isApprove ? (en ? 'Approved' : '已批准') : (en ? 'Rejected' : '已拒绝'));
        }
      } catch (err) {
        toast(describeApiError(err), true);
      }
    };
    const pdiff = apr.kind === 'persona_diff' && apr.personaDiff ? apr.personaDiff : null;
    chatColumnEl.append(
      h(
        'div',
        { class: 'inline-card', 'data-approval-id': apr.id, 'data-approval-kind': apr.kind },
        h(
          'div',
          { class: 'inline-card-title', style: { display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' } },
          icon('shield', 16),
          h('span', { text: apr.title || (en ? 'Approval Required' : '需要您的确认') }),
          catTagText ? h('span', { class: 'tag', text: catTagText }) : null,
        ),
        h('div', { class: 'inline-card-body', text: metaParts.join(' · ') || apr.summary || '' }),
        pdiff
          ? h(
              'div',
              { class: 'persona-diff-box' },
              h('div', { class: 'persona-diff-del', text: `- [${pdiff.personaName || pdiff.personaId || 'MioAgent'}]\n${pdiff.before || '(空)'}` }),
              h('div', { class: 'persona-diff-add', text: `+ [${pdiff.personaName || pdiff.personaId || 'MioAgent'}]\n${pdiff.after || ''}` }),
            )
          : null,
        apr.planText ? h('pre', { style: { margin: '6px 0', padding: '8px', borderRadius: '6px', background: 'var(--bg-elev)', fontSize: '12px', whiteSpace: 'pre-wrap' }, text: apr.planText }) : null,
        h(
          'div',
          { class: 'inline-card-actions', style: { flexWrap: 'wrap' } },
          h(
            'button',
            { class: 'btn btn-primary btn-sm', onClick: () => void resolveCard('approve') },
            isFirstMcp ? (en ? 'Allow for This Chat' : '允许（本轮免再次确认）') : (en ? 'Allow Once' : '仅本次允许'),
          ),
          allowCategory
            ? h('button', { class: 'btn btn-sm', onClick: () => void resolveCard('approve_turn') }, en ? 'Allow Category This Chat' : '本轮对话允许此类操作')
            : null,
          h('button', { class: 'btn btn-sm', onClick: () => void resolveCard('reject') }, en ? 'Reject' : '拒绝'),
        ),
      ),
    );
  }

  // Inline Sandbox Approval Cards
  // QA-07: Instant <100ms visual feedback while task is running (skip duplicate avatar when agent bubble is already streaming)
  const lastMsgNow = th.messages.length ? th.messages[th.messages.length - 1] : null;
  const alreadyStreamingAgent = Boolean(lastMsgNow && lastMsgNow.role === 'agent' && !lastMsgNow.wakeup && (String(lastMsgNow.text || '').trim() || String(lastMsgNow.thinking || '').trim()));
  if (state.running && !alreadyStreamingAgent) {
    const enRun = state.lang === 'en';
    const lastStep = state.steps.length ? state.steps[state.steps.length - 1] : null;
    const statusText = lastStep
      ? (enRun ? `Working on: ${humanizeToolAction(lastStep.title)}…` : `正在执行：${humanizeToolAction(lastStep.title)}…`)
      : (enRun ? 'Understanding your request…' : '正在理解你的需求并规划步骤…');
    const phaseMs = Math.round((typeof performance !== 'undefined' ? performance.now() : Date.now()) % 1600);
    chatColumnEl.append(
      h(
        'div',
        { class: 'msg-row agent instant-progress-row' },
        h('img', { class: 'msg-avatar', src: './assets/mio-avatar.svg', alt: 'MioAgent' }),
        h(
          'div',
          { class: 'msg-bubble instant-progress-card' },
          h('div', { class: 'instant-progress-head' }, h('span', { class: 'instant-dot' }), h('span', { text: statusText })),
          h('div', { class: 'instant-progress-bar' }, h('div', { class: 'instant-progress-fill', style: { animationDelay: `-${phaseMs}ms` } })),
        ),
      ),
    );
  }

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
    if (forceScroll || (chatAutoScrollPinned && wasNearBottom)) {
      chatStageEl.scrollTop = chatStageEl.scrollHeight;
      chatAutoScrollPinned = true;
    } else {
      chatStageEl.scrollTop = prevScrollTop;
    }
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

  browserHostEl = h('div', { class: 'browser-host' });
  chatColumnEl = h('div', { class: 'chat-column' });
  chatStageEl = h('div', { class: 'chat-stage' }, chatColumnEl);
  chatStageEl.addEventListener('scroll', () => {
    const dist = chatStageEl.scrollHeight - chatStageEl.scrollTop - chatStageEl.clientHeight;
    chatAutoScrollPinned = dist < 72;
  }, { passive: true });

  attachmentsEl = h('div', { class: 'composer-attachments' });
  const fileInput = h('input', { type: 'file', style: { display: 'none' } });
  fileInput.addEventListener('change', async () => {
    const file = fileInput.files && fileInput.files[0];
    if (!file) return;
    if (file.size > 25 * 1024 * 1024) {
      toast(state.lang === 'en' ? `${file.name} exceeds the 25 MB limit.` : `${file.name} 超过单文件 25 MB 限制`, true);
      fileInput.value = '';
      return;
    }
    const isImg = Boolean((file.type && file.type.startsWith('image/')) || /\.(png|jpe?g|gif|webp|bmp|svg)$/i.test(file.name));
    const previewUrl = isImg ? URL.createObjectURL(file) : '';
    const abortCtrl = new AbortController();
    const tempItem = { id: `tmp-${Date.now()}`, name: file.name, isImage: isImg, previewUrl, uploading: true, percent: 5, abortCtrl };
    state.attachments.push(tempItem);
    renderAttachments();
    try {
      const res = await api.uploadFile({
        file,
        filename: file.name,
        conversationId: identity.getConversationId(),
        signal: abortCtrl.signal,
        onProgress: ({ percent }) => { tempItem.percent = percent; renderAttachments(); },
      });
      tempItem.uploading = false;
      tempItem.abortCtrl = null;
      tempItem.percent = 100;
      tempItem.id = res?.id || res?.uploadId || file.name;
      tempItem.path = res?.path;
      renderAttachments();
      toast(`${t('uploaded')}: ${file.name}`);
    } catch (err) {
      state.attachments = state.attachments.filter((x) => x !== tempItem);
      if (previewUrl && previewUrl.startsWith('blob:')) { try { URL.revokeObjectURL(previewUrl); } catch {} }
      renderAttachments();
      if (err?.code === 'ABORTED') toast(state.lang === 'en' ? 'Upload cancelled' : '已取消上传');
      else toast(describeApiError(err), true);
    }
    fileInput.value = '';
  });

  composerInputEl = h('div', {
    class: 'composer-input composer-editable',
    contenteditable: 'true',
    role: 'textbox',
    'aria-multiline': 'true',
    'data-placeholder': t('composerPlaceholder'),
  });
  const getComposerText = () => {
    if (!composerInputEl) return '';
    if ('value' in composerInputEl && typeof composerInputEl.value === 'string' && composerInputEl.tagName === 'TEXTAREA') return composerInputEl.value;
    let out = '';
    const walk = (node) => {
      if (node.nodeType === 3) out += node.textContent || '';
      else if (node.nodeType === 1) {
        if (node.classList?.contains('at-pill')) {
          out += `@${node.dataset.mentionName || node.textContent?.replace(/^@/, '') || ''}`;
        } else if (node.tagName === 'BR') out += '\n';
        else {
          for (const ch of node.childNodes) walk(ch);
          if (node.tagName === 'DIV' || node.tagName === 'P') out += '\n';
        }
      }
    };
    for (const ch of composerInputEl.childNodes) walk(ch);
    return out;
  };
  const getComposerMentions = () => {
    if (!composerInputEl || !composerInputEl.querySelectorAll) return [];
    return Array.from(composerInputEl.querySelectorAll('.at-pill')).map((el) => ({
      id: el.dataset.mentionId || '',
      name: el.dataset.mentionName || '',
      tier: el.dataset.mentionTier || 'connector',
    })).filter((m) => m.name);
  };
  const setComposerText = (str) => {
    if (!composerInputEl) return;
    composerInputEl.textContent = String(str || '');
  };
  const placeCaretAtEnd = () => {
    if (!composerInputEl) return;
    composerInputEl.focus();
    try {
      const range = document.createRange();
      range.selectNodeContents(composerInputEl);
      range.collapse(false);
      const sel = window.getSelection();
      sel?.removeAllRanges();
      sel?.addRange(range);
    } catch {}
  };
  const getTextBeforeCaret = () => {
    try {
      const sel = window.getSelection();
      if (!sel || !sel.rangeCount || !composerInputEl.contains(sel.anchorNode)) return getComposerText();
      const range = sel.getRangeAt(0).cloneRange();
      range.selectNodeContents(composerInputEl);
      range.setEnd(sel.anchorNode, sel.anchorOffset);
      return range.toString();
    } catch {
      return getComposerText();
    }
  };
  const insertMentionPill = (c) => {
    const tierClass = c.isDoc ? 'tier-doc' : (c.tier === 'system' ? 'tier-system' : (c.tier === 'platform' ? 'tier-platform' : 'tier-user'));
    const pill = h('span', {
      class: `at-pill ${tierClass}`,
      contenteditable: 'false',
      'data-mention-id': String(c.id || ''),
      'data-mention-name': String(c.name || c.id || ''),
      'data-mention-tier': c.isDoc ? 'doc' : String(c.tier || 'user'),
      text: `@${c.name || c.id}`,
    });
    const spaceNode = document.createTextNode(' ');
    try {
      const sel = window.getSelection();
      if (sel && sel.rangeCount && composerInputEl.contains(sel.anchorNode) && sel.anchorNode.nodeType === 3) {
        const node = sel.anchorNode;
        const offset = sel.anchorOffset;
        const before = (node.textContent || '').slice(0, offset);
        const m = before.match(/@([^\s@]*)$/);
        if (m) {
          const r = document.createRange();
          r.setStart(node, m.index ?? 0);
          r.setEnd(node, offset);
          r.deleteContents();
          r.insertNode(spaceNode);
          r.insertNode(pill);
          const next = document.createRange();
          next.setStartAfter(spaceNode);
          next.collapse(true);
          sel.removeAllRanges();
          sel.addRange(next);
          composerInputEl.focus();
          return;
        }
      }
    } catch {}
    composerInputEl.append(pill, spaceNode);
    placeCaretAtEnd();
  };
  if (state.draftPrompt) {
    setComposerText(state.draftPrompt);
    state.draftPrompt = '';
  }
  const slashMenuEl = h('div', { class: 'slash-menu', style: { display: 'none' } });
  const planModeBarEl = h('div', { class: 'plan-mode-bar', style: { display: state.planMode ? 'flex' : 'none' } });
  const syncPlanModeBar = () => {
    planModeBarEl.textContent = '';
    if (!state.planMode) {
      planModeBarEl.style.display = 'none';
      return;
    }
    planModeBarEl.style.display = 'flex';
    planModeBarEl.append(
      h('span', { text: state.lang === 'en' ? 'Plan mode active' : '规划模式中' }),
      h('button', {
        type: 'button',
        text: state.lang === 'en' ? 'Exit (/plan off)' : '退出 (/plan off)',
        onClick: () => {
          state.planMode = false;
          syncPlanModeBar();
        },
      }),
    );
  };
  syncPlanModeBar();

  const SLASH_COMMANDS = [
    {
      cmd: '/plan',
      desc: () => (state.lang === 'en' ? 'Enter Plan Mode' : '进入规划模式'),
      run: () => {
        state.planMode = true;
        syncPlanModeBar();
        toast(state.lang === 'en' ? 'Plan mode enabled' : '已开启规划模式');
      },
    },
    {
      cmd: '/plan off',
      desc: () => (state.lang === 'en' ? 'Exit Plan Mode' : '退出规划模式'),
      run: () => {
        state.planMode = false;
        syncPlanModeBar();
        toast(state.lang === 'en' ? 'Plan mode disabled' : '已退出规划模式');
      },
    },
    {
      cmd: '/compact',
      desc: () => (state.lang === 'en' ? 'Compact conversation context' : '压缩当前会话上下文'),
      run: async () => {
        const enC = state.lang === 'en';
        const th = currentThread();
        const convId = th?.id || identity.getConversationId();
        toast(enC ? 'Compacting context…' : '正在压缩当前会话上下文…');
        try {
          const res = await api.compactConversation({ conversationId: convId });
          const count = Number(res?.compactedCount ?? res?.count ?? 0);
          const msgTxt = enC
            ? `Context compacted${count ? ` (${count} messages summarized)` : ''}.`
            : `已完成上下文压缩${count ? `（已整理 ${count} 条历史记录）` : '，已保留关键摘要'}。`;
          toast(msgTxt);
          if (th) {
            if (!Array.isArray(th.messages)) th.messages = [];
            th.messages.push({
              id: `sys-compact-${Date.now()}`,
              role: 'agent',
              isNotice: true,
              text: msgTxt,
              ts: Date.now(),
            });
            th.updatedAt = Date.now();
            saveThreads();
            renderChatMessagesOnly({ forceScroll: true });
          }
        } catch (err) {
          toast(describeApiError(err), true);
        }
      },
    },
    {
      cmd: '/clear',
      desc: () => (state.lang === 'en' ? 'Clear current conversation' : '清空当前会话记录'),
      run: async () => {
        const th = currentThread();
        const rt = getRuntime(th.id);
        th.messages = [];
        th.browserScreenshots = [];
        th.updatedAt = Date.now();
        rt.steps = [];
        rt.thinkingText = '';
        rt.logs = [];
        rt.pendingPlans = [];
        rt.pendingQuestion = null;
        saveThreads();
        renderChatMessagesOnly();
        renderSidebar();
        if (state.inspectorOpen) renderInspector();
        try {
          await fetch(`/api/mirror/conversations/${encodeURIComponent(th.id)}/clear`, {
            method: 'POST',
            credentials: 'same-origin',
            headers: identity.headers ? identity.headers() : {},
          });
        } catch { /* ignore */ }
        toast(state.lang === 'en' ? 'Cleared current conversation' : '已清空当前会话记录');
      },
    },
  ];

  let slashOpen = false;
  let atForceOpen = false;
  let slashForceOpen = false;
  let slashIndex = 0;
  let slashFiltered = [];
  let cachedAtConnectors = null;
  let cachedAtLoadedWithAuth = false;

  const FALLBACK_AT_BUILTINS = () => {
    const en = state.lang === 'en';
    return [
      { id: 'sys__search', name: en ? 'Public Web Search' : '公共联网检索沙盒', tier: 'system', enabled: true },
      { id: 'sys__browser', name: en ? 'Cloud Browser Sandbox (v4)' : '云端原生浏览器沙盒 (v4)', tier: 'system', enabled: true },
      { id: 'sys__workspace', name: en ? 'Workspace Docs & Memory' : '工作区文档与记忆助手', tier: 'system', enabled: true },
      { id: 'sys__script', name: en ? 'Isolated Script Sandbox' : '隔离脚本沙盒 (Docker)', tier: 'system', enabled: true },
      { id: 'sys__platform', name: en ? 'Platform Settings Helper' : '平台用户设置助手', tier: 'system', enabled: true },
    ];
  };

  const ensureAtConnectors = async () => {
    const curAuth = Boolean(state.auth?.authenticated);
    if (Array.isArray(cachedAtConnectors) && cachedAtConnectors.length > 0 && cachedAtLoadedWithAuth === curAuth) {
      return cachedAtConnectors;
    }
    const items = [];
    try {
      const dRes = await api.listDocs();
      const docs = Array.isArray(dRes?.docs) ? dRes.docs : [];
      for (const d of docs.slice(0, 12)) {
        const title = d.title || d.name || d.id;
        items.push({ id: d.id || d.docId || title, name: title, tier: 'doc', enabled: true, isDoc: true });
      }
    } catch { /* ignore */ }
    try {
      const res = await api.getConnectors();
      const list = Array.isArray(res?.connectors)
        ? res.connectors
        : [
            ...(Array.isArray(res?.tiers?.system) ? res.tiers.system : []),
            ...(Array.isArray(res?.tiers?.platform) ? res.tiers.platform : []),
            ...(Array.isArray(res?.tiers?.user) ? res.tiers.user : []),
          ];
      for (const c of list) items.push(c);
    } catch { /* ignore */ }
    if (!items.length) {
      // Never permanently cache empty list; return fallback builtins for immediate @ menu
      return FALLBACK_AT_BUILTINS();
    }
    cachedAtConnectors = items;
    cachedAtLoadedWithAuth = curAuth;
    return cachedAtConnectors;
  };

  const hideSlashMenu = () => {
    slashOpen = false;
    slashForceOpen = false;
    atForceOpen = false;
    slashMenuEl.classList.remove('is-at-menu');
    slashMenuEl.style.display = 'none';
    slashMenuEl.textContent = '';
  };

  const renderSlashMenu = ({ forceSlash = false, forceAt = false } = {}) => {
    const val = getComposerText();
    const before = getTextBeforeCaret();
    const atMatch = !forceSlash ? before.match(/@([^\s@]*)$/) : null;
    const useAt = !forceSlash && (Boolean(atMatch) || forceAt || atForceOpen);
    if (useAt) {
      slashForceOpen = false;
      const q = atMatch ? (atMatch[1] || '').toLowerCase() : '';
      let sourceList = Array.isArray(cachedAtConnectors) && cachedAtConnectors.length ? cachedAtConnectors : null;
      if (!sourceList) {
        // BUG-06: Render fallback builtins synchronously on first click (0ms popup), then upgrade silently
        sourceList = FALLBACK_AT_BUILTINS();
        void ensureAtConnectors().then((loaded) => {
          if (Array.isArray(loaded) && loaded.length) {
            cachedAtConnectors = loaded;
            if (slashOpen && slashMenuEl.classList.contains('is-at-menu')) {
              renderSlashMenu({ forceAt: Boolean(forceAt || atForceOpen) });
            }
          }
        });
      }
      const matches = sourceList
        .filter((c) => !q || String(c.name || '').toLowerCase().includes(q) || String(c.id || '').toLowerCase().includes(q))
        .slice(0, 8);
      if (!matches.length) {
        hideSlashMenu();
        return;
      }
      const formatAtTier = (c) => {
        const en = state.lang === 'en';
        let base;
        if (c.isDoc) base = en ? 'Doc' : '文档';
        else if (c.tier === 'system') base = en ? 'Built-in' : '内置';
        else if (c.tier === 'platform') base = en ? 'Platform' : '平台';
        else base = en ? 'My Connector' : '我的连接器';
        return c.enabled === false ? `${base} · ${en ? 'Off' : '未启用'}` : base;
      };
      slashFiltered = matches.map((c) => ({
        name: c.name || c.id,
        tierLabel: formatAtTier(c),
        isAt: true,
        connector: c,
        run: () => {
          insertMentionPill(c);
          if (!Array.isArray(state.attachedConnectors)) state.attachedConnectors = [];
          if (!state.attachedConnectors.some((x) => x.id === c.id)) {
            state.attachedConnectors.push({ id: c.id, slug: c.id, name: c.name || c.id });
          }
          atForceOpen = false;
          composerInputEl.focus();
        },
      }));
      if (slashIndex >= slashFiltered.length) slashIndex = 0;
      slashOpen = true;
      slashMenuEl.classList.add('is-at-menu');
      slashMenuEl.style.display = 'flex';
      slashMenuEl.textContent = '';
      slashFiltered.forEach((item, idx) => {
        slashMenuEl.append(
          h(
            'button',
            {
              type: 'button',
              class: `slash-item ${idx === slashIndex ? 'active' : ''}`,
              onMouseDown: (ev) => {
                ev.preventDefault();
                hideSlashMenu();
                void item.run();
              },
            },
            h(
              'span',
              { class: 'at-item-main' },
              h('span', { class: 'at-prefix', text: '@' }),
              h('span', { class: 'at-name', text: item.name }),
            ),
            h('span', { class: 'at-tier-badge', text: item.tierLabel }),
          ),
        );
      });
      return;
    }

    const useForced = forceSlash || slashForceOpen;
    if (!useForced && (!val.startsWith('/') || val.includes('\n'))) {
      hideSlashMenu();
      return;
    }
    const q = useForced ? '/' : val.trim().toLowerCase();
    slashFiltered = useForced
      ? SLASH_COMMANDS
      : SLASH_COMMANDS.filter((item) => item.cmd.toLowerCase().startsWith(q));
    if (!slashFiltered.length) {
      hideSlashMenu();
      return;
    }
    if (slashIndex >= slashFiltered.length) slashIndex = 0;
    slashOpen = true;
    slashMenuEl.classList.remove('is-at-menu');
    slashMenuEl.style.display = 'flex';
    slashMenuEl.textContent = '';
    slashFiltered.forEach((item, idx) => {
      slashMenuEl.append(
        h(
          'button',
          {
            type: 'button',
            class: `slash-item ${idx === slashIndex ? 'active' : ''}`,
            onMouseDown: (ev) => {
              ev.preventDefault();
              if (!useForced && getComposerText().startsWith('/')) setComposerText('');
              hideSlashMenu();
              void item.run();
            },
          },
          h('span', { class: 'slash-cmd', text: item.cmd }),
          h('span', { class: 'slash-desc', text: item.desc() }),
        ),
      );
    });
  };

  composerInputEl.addEventListener('input', () => {
    document.dispatchEvent(new CustomEvent('mio-close-popovers'));
    const before = getTextBeforeCaret();
    if (atForceOpen && !/@([^\s@]*)$/.test(before)) {
      atForceOpen = false;
    }
    renderSlashMenu();
  });
  composerInputEl.addEventListener('keydown', (e) => {
    // Phase 3: Guard against CJK IME composition Enter
    if (e.isComposing || e.keyCode === 229) return;
    if (slashOpen && slashFiltered.length) {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        slashIndex = (slashIndex + 1) % slashFiltered.length;
        renderSlashMenu();
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        slashIndex = (slashIndex - 1 + slashFiltered.length) % slashFiltered.length;
        renderSlashMenu();
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        hideSlashMenu();
        return;
      }
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        const chosen = slashFiltered[slashIndex];
        if (!chosen?.isAt && getComposerText().startsWith('/')) setComposerText('');
        hideSlashMenu();
        if (chosen) void chosen.run();
        return;
      }
    }
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      const raw = getComposerText();
      state._pendingMentions = getComposerMentions();
      const trimmed = raw.trim();
      const trimmedLower = trimmed.toLowerCase();
      if (trimmedLower === '/plan') {
        setComposerText('');
        state.planMode = true;
        syncPlanModeBar();
        return;
      }
      if (trimmedLower === '/plan off') {
        setComposerText('');
        state.planMode = false;
        syncPlanModeBar();
        return;
      }
      if (trimmedLower === '/compact') {
        setComposerText('');
        const cCmd = SLASH_COMMANDS.find((c) => c.cmd === '/compact');
        if (cCmd) void cCmd.run();
        return;
      }
      if (trimmedLower.startsWith('/plan ') && trimmed.length > 6) {
        setComposerText('');
        state.planMode = true;
        syncPlanModeBar();
        void sendPrompt(trimmed.slice(6).trim());
        return;
      }
      setComposerText('');
      void sendPrompt(raw);
    }
  });
  composerInputEl.addEventListener('paste', async (e) => {
    const items = e.clipboardData?.items;
    if (!items) return;
    const imgFiles = [];
    for (const item of items) {
      if (item.kind === 'file' && item.type.startsWith('image/')) {
        const f = item.getAsFile();
        if (f) imgFiles.push(f);
      }
    }
    if (!imgFiles.length) {
      const plain = e.clipboardData?.getData('text/plain');
      if (typeof plain === 'string') {
        e.preventDefault();
        document.execCommand('insertText', false, plain);
      }
      return;
    }
    e.preventDefault();
    for (const file of imgFiles) {
      if (file.size > 25 * 1024 * 1024) {
        toast(state.lang === 'en' ? 'Image exceeds the 25 MB limit.' : '图片超过单文件 25 MB 限制', true);
        continue;
      }
      const fname = file.name || `paste-${Date.now()}.png`;
      const previewUrl = URL.createObjectURL(file);
      const abortCtrl = new AbortController();
      const tempItem = { id: `tmp-${Date.now()}`, name: fname, isImage: true, previewUrl, uploading: true, percent: 5, abortCtrl };
      state.attachments.push(tempItem);
      renderAttachments();
      try {
        const res = await api.uploadFile({
          file,
          conversationId: identity.getConversationId(),
          filename: fname,
          signal: abortCtrl.signal,
          onProgress: ({ percent }) => { tempItem.percent = percent; renderAttachments(); },
        });
        tempItem.uploading = false;
        tempItem.abortCtrl = null;
        tempItem.percent = 100;
        tempItem.id = res?.id || res?.uploadId || res?.fileId || fname;
        tempItem.path = res?.path || res?.relPath;
        tempItem.name = res?.name || fname;
        renderAttachments();
        toast(`${t('uploaded')}: ${tempItem.name}`);
      } catch (err) {
        state.attachments = state.attachments.filter((x) => x !== tempItem);
        if (previewUrl && previewUrl.startsWith('blob:')) { try { URL.revokeObjectURL(previewUrl); } catch {} }
        renderAttachments();
        if (err?.code === 'ABORTED') toast(state.lang === 'en' ? 'Upload cancelled' : '已取消上传');
        else toast(describeApiError(err), true);
      }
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

  // QA-32 (D-06): Unified Model + Reasoning Effort single clean popover (zero '100% 消耗' clutter)
  const getLiveModels = () => (Array.isArray(state.models) && state.models.length ? state.models : [{ id: 'default', label: 'DeepSeek-V4.1-Flash' }]);
  const enM = state.lang === 'en';
  const effortLabel = (lv) => {
    if (lv === 'low') return enM ? 'Low' : '低';
    if (lv === 'high') return enM ? 'High' : '高';
    return enM ? 'Medium' : '中';
  };
  let modelPopOpen = false;
  const modelPopEl = h('div', { class: 'model-effort-popover hidden' });
  const modelTriggerEl = h('button', { class: 'model-effort-trigger', type: 'button', 'aria-label': 'Model & Reasoning Effort' });
  modelSelectEl = h('div', { class: 'model-effort-wrap' }, modelPopEl, modelTriggerEl);
  const thinkingCtrlWrap = h('span', { style: { display: 'none' } });

  const renderUnifiedModelPicker = () => {
    const models = getLiveModels();
    const cur = models.find((x) => (typeof x === 'string' ? x : x.id || x.name) === state.selectedModel) || models[0];
    const curId = typeof cur === 'string' ? cur : cur.id || cur.name;
    const curLabel = typeof cur === 'string' ? cur : cur.label || cur.name || cur.id;
    const cap = cur && typeof cur === 'object' ? cur.thinkingCapability : null;

    let badge = '';
    let effortActive = false;
    if (cap?.mode === 'always_on') { badge = enM ? 'Thinking' : '深度思考'; effortActive = true; }
    else if (cap?.mode === 'toggleable') { badge = state.thinkingEnabled ? (enM ? 'Think On' : '思考开') : (enM ? 'Think Off' : '思考关'); effortActive = Boolean(state.thinkingEnabled); }
    else if (cap?.mode === 'effort') { badge = effortLabel(state.thinkingEffort || cap.defaultEffort || 'medium'); effortActive = (state.thinkingEffort || cap.defaultEffort) === 'high'; }

    modelTriggerEl.textContent = '';
    modelTriggerEl.append(h('span', { class: 'model-trigger-name', text: curLabel }));
    if (badge) modelTriggerEl.append(h('span', { class: `model-trigger-effort${effortActive ? ' is-on' : ''}`, text: badge }));
    modelTriggerEl.append(icon('chevronDown', 12));

    modelPopEl.textContent = '';
    modelPopEl.append(h('div', { class: 'model-pop-heading', text: enM ? 'Model' : '选择模型' }));
    for (const m of models) {
      const id = typeof m === 'string' ? m : m.id || m.name;
      const lbl = typeof m === 'string' ? m : m.label || m.name || m.id;
      modelPopEl.append(
        h(
          'button',
          {
            class: `model-pop-item ${id === curId ? 'active' : ''}`,
            type: 'button',
            onClick: () => {
              state.selectedModel = id;
              const mc = m && typeof m === 'object' ? m.thinkingCapability : null;
              if (mc) {
                if (typeof mc.defaultEnabled === 'boolean') state.thinkingEnabled = mc.defaultEnabled;
                if (mc.defaultEffort) state.thinkingEffort = mc.defaultEffort;
              }
              renderUnifiedModelPicker();
            },
          },
          h('span', { text: lbl }),
          id === curId ? h('span', { class: 'model-pop-check', text: '✓' }) : null,
        ),
      );
    }

    const effMode = cap?.mode || 'effort';
    if (effMode !== 'none') {
      modelPopEl.append(h('div', { class: 'model-pop-heading', style: { marginTop: '8px' }, text: enM ? 'Reasoning Effort' : '思考强度' }));
      if (effMode === 'always_on') {
        modelPopEl.append(h('div', { class: 'list-row-sub', style: { padding: '4px 8px' }, text: enM ? 'Always-on deep reasoning' : '此模型默认开启深度思考' }));
      } else if (effMode === 'toggleable') {
        modelPopEl.append(
          h(
            'div',
            { class: 'effort-seg-row' },
            ...[false, true].map((val) =>
              h(
                'button',
                {
                  class: `effort-seg-btn ${Boolean(state.thinkingEnabled) === val ? 'active' : ''}`,
                  type: 'button',
                  text: val ? (enM ? 'On' : '开启') : (enM ? 'Off' : '关闭'),
                  onClick: () => {
                    state.thinkingEnabled = val;
                    renderUnifiedModelPicker();
                  },
                },
              ),
            ),
          ),
        );
      } else {
        const levels = cap?.levels || ['low', 'medium', 'high'];
        const curEff = state.thinkingEffort || cap?.defaultEffort || 'medium';
        modelPopEl.append(
          h(
            'div',
            { class: 'effort-seg-row' },
            ...levels.map((lv) =>
              h(
                'button',
                {
                  class: `effort-seg-btn ${curEff === lv ? 'active' : ''}`,
                  type: 'button',
                  text: effortLabel(lv),
                  onClick: () => {
                    state.thinkingEffort = lv;
                    renderUnifiedModelPicker();
                  },
                },
              ),
            ),
          ),
        );
      }
    }
  };

  modelTriggerEl.addEventListener('click', (ev) => {
    ev.stopPropagation();
    const nextOpen = !modelPopOpen;
    if (nextOpen) {
      document.dispatchEvent(new CustomEvent('mio-close-popovers', { detail: { except: modelSelectEl } }));
      hideSlashMenu();
    }
    modelPopOpen = nextOpen;
    if (modelPopOpen) {
      renderUnifiedModelPicker();
      if (!Array.isArray(state.models) || state.models.length <= 1) {
        void api.getModels().then((res) => {
          const list = Array.isArray(res?.models) ? res.models : Array.isArray(res) ? res : [];
          if (list.length) {
            state.models = list;
            renderUnifiedModelPicker();
          }
        }).catch(() => {});
      }
    }
    modelPopEl.classList.toggle('hidden', !modelPopOpen);
  });
  document.addEventListener('mio-close-popovers', (ev) => {
    if (ev.detail?.except !== modelSelectEl && modelPopOpen) {
      modelPopOpen = false;
      modelPopEl.classList.add('hidden');
    }
  });
  document.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape') {
      if (modelPopOpen) {
        modelPopOpen = false;
        modelPopEl.classList.add('hidden');
      }
      if (slashOpen) hideSlashMenu();
      document.dispatchEvent(new CustomEvent('mio-close-popovers'));
    }
  });
  document.addEventListener('click', () => {
    if (modelPopOpen) {
      modelPopOpen = false;
      modelPopEl.classList.add('hidden');
    }
    document.querySelectorAll('.msg-more-pop:not(.hidden)').forEach((el) => el.classList.add('hidden'));
    document.querySelectorAll('.msg-row.more-open').forEach((el) => el.classList.remove('more-open'));
  });
  renderUnifiedModelPicker();

  sendBtnEl = h('button', {
    class: 'btn-send',
    onClick: () => {
      const val = getComposerText();
      if (state.running && !val.trim()) {
        void cancelRunningTask();
      } else {
        state._pendingMentions = getComposerMentions();
        setComposerText('');
        void sendPrompt(val);
      }
    },
  });
  updateComposerButton();

  const quotaNearLimit = Boolean(
    state.quota?.nearLimit
    || (typeof state.quota?.remainingPercent === 'number' && state.quota.remainingPercent <= 10)
    || (typeof state.quota?.hourlyRemainingPercent === 'number' && state.quota.hourlyRemainingPercent <= 10),
  );
  const quotaWarnBannerEl = quotaNearLimit
    ? h(
        'div',
        {
          class: 'plan-mode-bar',
          style: { background: 'rgba(217, 119, 6, 0.14)', borderColor: 'rgba(217, 119, 6, 0.4)', color: 'var(--ink)' },
        },
        h('span', {
          text: state.lang === 'en'
            ? 'Quota usage has reached 90%+. Usage refreshes automatically on hourly/daily windows.'
            : '当前额度使用已达 90% 以上，接近上限（按小时/每日窗口自动恢复）。',
        }),
      )
    : null;

  const composerWrap = h(
    'div',
    { class: 'composer-wrap' },
    quotaWarnBannerEl,
    planModeBarEl,
    h(
      'div',
      { class: 'composer-box' },
      slashMenuEl,
      attachmentsEl,
      composerInputEl,
      h(
        'div',
        { class: 'composer-bar' },
        (() => {
          const enC = state.lang === 'en';
          let plusMenuOpen = false;
          const plusPop = h(
            'div',
            { class: 'composer-plus-menu hidden' },
            h(
              'button',
              {
                class: 'composer-plus-item',
                type: 'button',
                onClick: () => {
                  plusMenuOpen = false;
                  plusPop.classList.add('hidden');
                  fileInput.click();
                },
              },
              icon('plus', 14),
              enC ? 'Upload Image or File' : '上传图片或文件',
            ),
            h(
              'button',
              {
                class: 'composer-plus-item',
                type: 'button',
                onClick: () => {
                  plusMenuOpen = false;
                  plusPop.classList.add('hidden');
                  state.planMode = !state.planMode;
                  syncPlanModeBar();
                },
              },
              icon('compass', 14),
              state.planMode ? (enC ? 'Turn off Plan Mode' : '关闭计划模式') : (enC ? 'Plan Mode' : '开启计划模式'),
            ),
            h(
              'button',
              {
                class: 'composer-plus-item',
                type: 'button',
                onClick: () => {
                  plusMenuOpen = false;
                  plusPop.classList.add('hidden');
                  void openBrowserManual();
                },
              },
              icon('monitor', 14),
              enC ? 'Open Cloud Browser' : '启动云端浏览器',
            ),
          );
          const closePlusOnOutside = (ev) => {
            if (!plusBtn.isConnected) {
              document.removeEventListener('click', closePlusOnOutside);
              return;
            }
            if (plusMenuOpen && !plusPop.contains(ev.target) && !plusBtn.contains(ev.target)) {
              plusMenuOpen = false;
              plusPop.classList.add('hidden');
            }
            if (
              slashOpen
              && (!slashMenuEl || !slashMenuEl.contains(ev.target))
              && (!composerInputEl || !composerInputEl.contains(ev.target))
              && !atBtn.contains(ev.target)
              && !slashBtn.contains(ev.target)
            ) {
              hideSlashMenu();
            }
          };
          document.addEventListener('click', closePlusOnOutside);
          const plusBtn = h(
            'button',
            {
              class: 'icon-btn',
              type: 'button',
              title: enC ? 'More actions' : '更多功能',
              onClick: (ev) => {
                ev.stopPropagation();
                hideSlashMenu();
                const nextOpen = !plusMenuOpen;
                if (nextOpen) document.dispatchEvent(new CustomEvent('mio-close-popovers', { detail: { except: plusPop } }));
                plusMenuOpen = nextOpen;
                plusPop.classList.toggle('hidden', !plusMenuOpen);
              },
            },
            icon('plus', 17),
          );
          document.addEventListener('mio-close-popovers', (ev) => {
            if (ev.detail?.except !== plusPop && plusMenuOpen) {
              plusMenuOpen = false;
              plusPop.classList.add('hidden');
            }
          });
          const atBtn = h(
            'button',
            {
              class: 'icon-btn composer-sym-btn',
              type: 'button',
              'aria-label': enC ? 'Mention docs or connectors (@)' : '引用文档或连接器 (@)',
              title: enC ? 'Mention docs or connectors (@)' : '引用文档或连接器 (@)',
              onMouseDown: (ev) => {
                // BUG-06: Prevent real mouse click from stealing contenteditable focus / selection race
                ev.preventDefault();
                ev.stopPropagation();
              },
              onClick: (ev) => {
                ev.stopPropagation();
                slashForceOpen = false;
                document.dispatchEvent(new CustomEvent('mio-close-popovers'));
                if (slashOpen && slashMenuEl.classList.contains('is-at-menu')) {
                  hideSlashMenu();
                  composerInputEl.focus();
                  return;
                }
                atForceOpen = true;
                slashIndex = 0;
                composerInputEl.focus();
                renderSlashMenu({ forceAt: true });
              },
            },
            icon('atSign', 16),
          );
          const slashBtn = h(
            'button',
            {
              class: 'icon-btn composer-sym-btn',
              type: 'button',
              'aria-label': enC ? 'Slash commands (/)' : '斜杠快捷指令 (/)',
              title: enC ? 'Slash commands (/)' : '斜杠快捷指令 (/)',
              onMouseDown: (ev) => {
                ev.preventDefault();
                ev.stopPropagation();
              },
              onClick: (ev) => {
                ev.stopPropagation();
                document.dispatchEvent(new CustomEvent('mio-close-popovers'));
                if (slashOpen && slashForceOpen) {
                  hideSlashMenu();
                } else {
                  slashForceOpen = true;
                  slashIndex = 0;
                  renderSlashMenu({ forceSlash: true });
                }
                composerInputEl.focus();
              },
            },
            icon('slash', 16),
          );
          composerPersonaEl = h('div', { class: 'model-effort-wrap composer-persona-wrap hidden' });
          return h('div', { class: 'composer-left', style: { position: 'relative' } }, fileInput, plusPop, plusBtn, atBtn, slashBtn, composerPersonaEl);
        })(),
        h('div', { class: 'composer-right' }, thinkingCtrlWrap, modelSelectEl, sendBtnEl),
      ),
    ),
  );

  viewContainerEl.append(browserHostEl, chatStageEl, composerWrap);
  renderAttachments();
  renderComposerPersona();
  renderBrowserStageOnly();
  renderChatMessagesOnly();
}

function renderInspector() {
  if (!inspectorEl || !inspectorBodyEl) return;
  const visible = state.inspectorOpen && state.view === 'chat';
  inspectorEl.classList.toggle('hidden', !visible);
  inspectorEl.setAttribute('aria-hidden', visible ? 'false' : 'true');
  if (!visible) {
    lastInspectorWasVisible = false;
    return;
  }
  const justOpened = !lastInspectorWasVisible;
  lastInspectorWasVisible = true;

  const isBrowserMode = state.inspectorTab === 'browser';
  const activeTh = typeof getActiveThread === 'function' ? getActiveThread() : null;
  const msgHasTerminal = Boolean(
    activeTh && Array.isArray(activeTh.messages) && activeTh.messages.some(
      (msg) => Array.isArray(msg.steps) && msg.steps.some(
        (s) => /bash|script|sandbox_exec|terminal/i.test(String(s.title || '')) || s.stepCategory === 'script' || Boolean(s.scriptCmd),
      ),
    ),
  );
  const hasTerminal = (Array.isArray(state.liveTerminalRuns) && state.liveTerminalRuns.length > 0)
    || (Array.isArray(state.steps) && state.steps.some((s) => /bash|script|sandbox_exec|terminal/i.test(String(s.title || '')) || s.stepCategory === 'script' || Boolean(s.scriptCmd)))
    || msgHasTerminal
    || (Array.isArray(state._terminalFocusSteps) && state._terminalFocusSteps.length > 0);

  if (state.inspectorTab === 'terminal' && !hasTerminal) state.inspectorTab = 'live';

  if (inspectorTitleEl) {
    inspectorTitleEl.textContent = isBrowserMode
      ? (state.lang === 'en' ? 'Browser View' : '浏览器')
      : t('inspectorTitle');
  }
  if (inspectorTabsEl) {
    inspectorTabsEl.style.display = isBrowserMode ? 'none' : '';
  }

  const pendingAppCount = (Array.isArray(state.pendingSandbox) ? state.pendingSandbox.length : 0)
    + (Array.isArray(state.pendingApprovals) ? state.pendingApprovals.length : 0)
    + (Array.isArray(state.approvals) ? state.approvals.filter((a) => a && a.status === 'pending').length : 0);
  const labelMap = {
    live: t('tabLive'),
    approvals: pendingAppCount > 0 ? `${t('tabApprovals')} (${pendingAppCount})` : t('tabApprovals'),
    docs: t('tabDocs'),
    terminal: state.lang === 'en' ? 'Terminal' : '终端',
  };
  const tabs = inspectorEl.querySelectorAll('.ins-tab');
  tabs.forEach((btn) => {
    const id = btn.dataset.tab;
    if (labelMap[id]) btn.textContent = labelMap[id];
    if (id === 'terminal') btn.style.display = hasTerminal ? '' : 'none';
    btn.classList.toggle('active', id === state.inspectorTab);
  });

  const tabOrder = ['live', 'approvals', 'docs', 'terminal'];
  const prevIdx = tabOrder.indexOf(lastRenderedInspectorTab);
  const nextIdx = tabOrder.indexOf(state.inspectorTab);
  let enterCls = '';
  if (!justOpened && !isBrowserMode && lastRenderedInspectorTab && lastRenderedInspectorTab !== state.inspectorTab) {
    if (prevIdx !== -1 && nextIdx !== -1) {
      enterCls = nextIdx > prevIdx ? 'ins-pane-enter-right' : 'ins-pane-enter-left';
    }
  }
  lastRenderedInspectorTab = state.inspectorTab;

  if (browserPaneHostEl) {
    browserPaneHostEl.classList.toggle('hidden', !isBrowserMode);
  }
  inspectorBodyEl.classList.toggle('hidden', isBrowserMode);

  if (isBrowserMode && browserPaneHostEl) {
    const sess = state.browserSession;
    const isV4 = Boolean(sess && sess.streamMode === 'v4-desktop' && sess.viewerPath);
    const curSid = isV4 ? String(sess.sessionId || '') : '';
    const curExp = Boolean(state.browserExpanded);
    const curSrc = isV4
      ? `${sess.viewerPath}?lang=${encodeURIComponent(state.lang || 'zh-CN')}&theme=${encodeURIComponent(state.theme || 'day')}&embed=1`
      : '';
    const reusable = isV4
      && mountedBrowserFrame.sessionId === curSid
      && mountedBrowserFrame.expanded === curExp
      && mountedBrowserFrame.embedSrc === curSrc
      && mountedBrowserFrame.node
      && browserPaneHostEl.contains(mountedBrowserFrame.node);
    if (!reusable) {
      browserPaneHostEl.textContent = '';
      const brNode = buildBrowserPanelNode();
      browserPaneHostEl.append(brNode);
      mountedBrowserFrame.sessionId = curSid;
      mountedBrowserFrame.expanded = curExp;
      mountedBrowserFrame.embedSrc = curSrc;
      mountedBrowserFrame.node = isV4 ? brNode : null;
    }
    return;
  }

  inspectorBodyEl.textContent = '';
  const contentNode = renderInspectorContent(state.inspectorTab, getPageCtx());
  if (enterCls && contentNode && contentNode.classList) {
    contentNode.classList.add(enterCls);
  }
  inspectorBodyEl.append(contentNode);
  requestAnimationFrame(() => syncInspectorTabIndicator(justOpened));
}

function buildShell() {
  appRoot.textContent = '';
  appRoot.classList.toggle('sidebar-collapsed', state.sidebarCollapsed);

  sidebarEl = h('aside', { class: 'sidebar' });

  topbarTitleEl = h('span', { class: 'topbar-title' });
  statusTextEl = h('span');
  let popoverHoverOpenedAt = 0;
  statusPillEl = h(
    'button',
    {
      type: 'button',
      class: 'status-pill',
      'aria-haspopup': 'true',
      onClick: (ev) => {
        ev.stopPropagation();
        const runningItems = getBackgroundTasksForPopover();
        if (!runningItems.length) {
          statusPopoverOpen = false;
          renderStatusPopover();
          return;
        }
        if (statusPopoverOpen && Date.now() - popoverHoverOpenedAt < 450) return;
        statusPopoverOpen = !statusPopoverOpen;
        if (statusPopoverOpen) void refreshTracesForTopbar(true);
        renderStatusPopover();
      },
    },
    h('span', { class: 'status-dot' }),
    statusTextEl,
  );
  statusPopoverEl = h('div', { class: 'status-tasks-popover', role: 'dialog' });
  const openStatusPopover = () => {
    if (statusPopoverHideTimer) { clearTimeout(statusPopoverHideTimer); statusPopoverHideTimer = null; }
    const runningItems = getBackgroundTasksForPopover();
    if (!runningItems.length) {
      statusPopoverOpen = false;
      renderStatusPopover();
      return;
    }
    if (!statusPopoverOpen) {
      statusPopoverOpen = true;
      popoverHoverOpenedAt = Date.now();
      void refreshTracesForTopbar(false);
      renderStatusPopover();
    }
  };
  const scheduleCloseStatusPopover = () => {
    if (statusPopoverHideTimer) clearTimeout(statusPopoverHideTimer);
    statusPopoverHideTimer = setTimeout(() => {
      statusPopoverHideTimer = null;
      statusPopoverOpen = false;
      renderStatusPopover();
    }, 220);
  };
  statusPillWrapEl = h(
    'div',
    {
      class: 'status-pill-wrap',
      onMouseEnter: openStatusPopover,
      onMouseLeave: scheduleCloseStatusPopover,
    },
    statusPillEl,
    statusPopoverEl,
  );

  topProgressEl = h('div', { id: 'top-progress-bar', class: 'top-progress-bar' });
  document.body.append(topProgressEl);

  // D-04: Topbar '记忆：开/关' permanently removed; memory reads stay silent & writes use Memory Approval Cards
  memoryToggleEl = null;
  themeBtnEl = h('button', { class: 'icon-btn', onClick: toggleTheme });
  langBtnEl = h('button', { class: 'icon-btn', onClick: cycleLang });
  browserBtnEl = h('button', {
    class: 'top-btn',
    onClick: () => {
      if (state.inspectorOpen && state.inspectorTab === 'browser') {
        state.inspectorOpen = false;
      } else {
        state.inspectorTab = 'browser';
        state.inspectorOpen = true;
      }
      renderInspector();
      renderTopbar();
    },
  });
  inspectorBtnEl = h('button', {
    class: 'top-btn',
    onClick: () => {
      if (state.inspectorOpen && state.inspectorTab !== 'browser') {
        state.inspectorOpen = false;
      } else {
        if (state.inspectorTab === 'browser') state.inspectorTab = 'live';
        state.inspectorOpen = true;
      }
      renderInspector();
      renderTopbar();
    },
  });

  const topbar = h(
    'header',
    { class: 'topbar' },
    h('div', { class: 'topbar-left' }, topbarTitleEl, statusPillWrapEl),
    h('div', { class: 'topbar-right' }, themeBtnEl, langBtnEl, browserBtnEl, inspectorBtnEl),
  );

  viewContainerEl = h('main', { class: 'view-container' });

  // Order strictly: 动态 -> 审批 -> 文档 (Browser is standalone via topbar button!)
  const tabDefs = [
    { id: 'live', label: () => t('tabLive') },
    { id: 'approvals', label: () => t('tabApprovals') },
    { id: 'docs', label: () => t('tabDocs') },
    { id: 'terminal', label: () => (state.lang === 'en' ? 'Terminal' : '终端') },
  ];
  inspectorBodyEl = h('div', { class: 'inspector-body' });
  browserPaneHostEl = h('div', { class: 'inspector-body browser-pane-host hidden' });

  // D-01: Resizable left-edge handle with auto-persisted width
  const resizerEl = h('div', { class: 'inspector-resizer', title: state.lang === 'en' ? 'Drag to resize panel' : '拖拽调整面板宽度' });
  resizerEl.addEventListener('mousedown', (ev) => {
    ev.preventDefault();
    const startX = ev.clientX;
    const startW = inspectorEl.getBoundingClientRect().width;
    inspectorEl.classList.add('is-resizing');
    const onMove = (mv) => {
      const nextW = Math.max(360, Math.min(820, Math.round(startW + (startX - mv.clientX))));
      inspectorEl.style.setProperty('--ins-w', `${nextW}px`);
      writeLS('mio_inspector_width', String(nextW));
      syncInspectorTabIndicator(true);
    };
    const onUp = () => {
      inspectorEl.classList.remove('is-resizing');
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  });

  inspectorTitleEl = h('span', { class: 'inspector-title', text: t('inspectorTitle') });
  inspectorTabIndicatorEl = h('span', { class: 'ins-tab-indicator', 'aria-hidden': 'true' });
  inspectorTabsEl = h(
    'div',
    { class: 'inspector-tabs' },
    inspectorTabIndicatorEl,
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
  );
  if (!inspectorResizeBound) {
    inspectorResizeBound = true;
    window.addEventListener('resize', () => {
      if (state.inspectorOpen) syncInspectorTabIndicator(true);
    });
  }

  const inspectorInner = h(
    'div',
    { class: 'inspector-inner' },
    h(
      'div',
      { class: 'inspector-head' },
      inspectorTitleEl,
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
    inspectorTabsEl,
    inspectorBodyEl,
    browserPaneHostEl,
  );
  inspectorEl = h(
    'aside',
    { class: 'inspector inspector-wide hidden', 'aria-hidden': 'true' },
    resizerEl,
    inspectorInner,
  );
  inspectorEl.style.setProperty('--ins-w', `${getSavedInspectorWidth()}px`);

  const mainCol = h(
    'div',
    { class: 'main' },
    topbar,
    h('div', { class: 'workspace-body' }, viewContainerEl),
  );

  appRoot.append(sidebarEl, mainCol, inspectorEl);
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
  const [healthRes, modelsRes, inboxRes, welcomeRes, personasRes, approvalsRes, quotaRes] = await Promise.allSettled([
    api.getHealth(),
    api.getModels(),
    api.listInbox({ unreadOnly: true }),
    fetch(`/api/welcome/cards?lang=${encodeURIComponent(state.lang)}`, { credentials: 'same-origin' }).then((r) => r.json()),
    api.listPersonas(),
    fetch('/api/mirror/approvals', { credentials: 'same-origin' }).then((r) => r.json()),
    fetch('/api/mirror/quota', { credentials: 'same-origin' }).then((r) => r.json()),
  ]);

  if (approvalsRes.status === 'fulfilled' && Array.isArray(approvalsRes.value?.approvals)) {
    state.approvals = approvalsRes.value.approvals;
    if (state.view === 'chat') renderChatMessagesOnly();
  }
  void refreshTracesForTopbar(true);
  if (quotaRes.status === 'fulfilled' && quotaRes.value?.quota) {
    state.quota = quotaRes.value.quota;
    if (state.view === 'chat') renderMainView();
  }

  if (personasRes.status === 'fulfilled' && Array.isArray(personasRes.value?.personas)) {
    state.personas = personasRes.value.personas;
    if (personasRes.value?.activePersonaId) {
      state.activePersonaId = personasRes.value.activePersonaId;
    }
    renderTopbar();
  }

  if (welcomeRes.status === 'fulfilled' && Array.isArray(welcomeRes.value?.cards)) {
    state.welcomeCards = welcomeRes.value.cards;
    if (state.view === 'chat') renderChatMessagesOnly();
  }

  if (healthRes.status === 'fulfilled') {
    state.health = healthRes.value || { ok: true };
    updateTopbarStatus();
  } else if (modelsRes.status === 'fulfilled' || welcomeRes.status === 'fulfilled') {
    state.health = { ok: true };
    updateTopbarStatus();
  }
  if (state.activeThreadId) {
    void hydrateThreadActivity(state.activeThreadId);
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
    state.unreadInbox = items.filter((n) => !n.read).length;
    renderSidebar();
  }
}

let browserReconnectCheckTimer = null;
window.addEventListener('message', (ev) => {
  if (ev.origin !== window.location.origin) return;
  if (ev.data?.type === 'mio-browser-ws-status') {
    const wsState = String(ev.data.state || '');
    const msgSid = String(ev.data.sessionId || '');
    if (!state.browserSession || (msgSid && state.browserSession.sessionId !== msgSid)) return;
    const pill = browserPaneHostEl?.querySelector('.v4-browser-panel-bar .status-pill');
    const en = state.lang === 'en';
    const tw = state.lang === 'zh-TW';
    if (wsState === 'connected') {
      if (browserReconnectCheckTimer) { clearTimeout(browserReconnectCheckTimer); browserReconnectCheckTimer = null; }
      if (pill) {
        pill.className = 'status-pill online';
        const txtNode = pill.lastChild;
        if (txtNode && txtNode.nodeType === 3) txtNode.nodeValue = en ? 'Live Browser' : (tw ? '即時瀏覽器' : '实时浏览器');
      }
    } else if (wsState === 'reconnecting') {
      if (pill) {
        pill.className = 'status-pill busy';
        const txtNode = pill.lastChild;
        if (txtNode && txtNode.nodeType === 3) txtNode.nodeValue = en ? 'Reconnecting…' : (tw ? '重連中…' : '重连中…');
      }
      if (!browserReconnectCheckTimer) {
        browserReconnectCheckTimer = setTimeout(async () => {
          browserReconnectCheckTimer = null;
          if (!state.browserSession) return;
          try {
            const res = await fetch('/api/mirror/sandbox/acquire', {
              method: 'POST',
              credentials: 'same-origin',
              headers: { 'content-type': 'application/json', ...(identity.headers ? identity.headers() : {}) },
              body: JSON.stringify({ conversationId: state.activeThreadId || currentThread()?.id || '', silent: true }),
            }).then((r) => r.json());
            if (res?.sessionId && state.browserSession && res.sessionId !== state.browserSession.sessionId) {
              state.browserSession = { ...state.browserSession, ...res };
              mountedBrowserFrame.sessionId = '';
              mountedBrowserFrame.embedSrc = '';
              mountedBrowserFrame.node = null;
              if (state.inspectorOpen) renderInspector();
            }
          } catch {}
        }, 6000);
      }
    }
    return;
  }
  if (ev.data?.type === 'mio-browser-owner-change') {
    const msgSid = String(ev.data.sessionId || '');
    if (!state.browserSession || (msgSid && state.browserSession.sessionId !== msgSid)) return;
    const nextOwner = ev.data.owner === 'human' ? 'human' : 'agent';
    state.browserSession.owner = nextOwner;
    if (nextOwner === 'human') {
      if (!state.browserExpanded) {
        state.browserExpanded = true;
        renderV4BrowserModal();
        renderInspector();
      }
      renderBrowserStageOnly();
      renderTopbar();
    } else {
      if (state.browserExpanded) {
        state.browserExpanded = false;
        closeRemoteBrowserModalDom();
        renderInspector();
      }
      renderBrowserStageOnly();
      renderTopbar();
    }
    return;
  }
  if (ev.data?.type === 'mio-browser-session-expired') {
    if (browserReconnectCheckTimer) { clearTimeout(browserReconnectCheckTimer); browserReconnectCheckTimer = null; }
    const expiredSid = String(ev.data.sessionId || '');
    if (state.browserSession && (!expiredSid || state.browserSession.sessionId === expiredSid)) {
      state.browserSession = null;
      state.browserExpanded = false;
      closeRemoteBrowserModalDom();
      mountedBrowserFrame.sessionId = '';
      mountedBrowserFrame.expanded = false;
      mountedBrowserFrame.embedSrc = '';
      mountedBrowserFrame.node = null;
      if (browserPaneHostEl) browserPaneHostEl.textContent = '';
      renderBrowserStageOnly();
      renderTopbar();
      if (state.inspectorOpen) renderInspector();
    }
  }
});

document.addEventListener('keydown', (e) => {
  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
    e.preventDefault();
    openCommandPalette(getPageCtx());
  } else if (e.key === 'Escape') {
    if (state.browserExpanded) {
      state.browserExpanded = false;
      closeRemoteBrowserModalDom();
      renderInspector();
      renderTopbar();
      return;
    }
    closeModal();
  }
});

/* Phase 3: Window-level Drag & Drop File/Image Upload (never opens new tab) */
let dragDepth = 0;
const dropOverlayEl = h('div', { class: 'drop-overlay hidden', text: state.lang === 'en' ? 'Drop files or images to attach' : '松开鼠标上传文件或图片' });
document.body.append(dropOverlayEl);
window.addEventListener('dragenter', (e) => {
  if (state.view !== 'chat') return;
  if (!e.dataTransfer?.types?.includes('Files')) return;
  e.preventDefault();
  dragDepth += 1;
  dropOverlayEl.textContent = state.lang === 'en' ? 'Drop files or images to attach' : '松开鼠标上传文件或图片';
  dropOverlayEl.classList.remove('hidden');
});
window.addEventListener('dragover', (e) => {
  if (state.view !== 'chat') return;
  if (!e.dataTransfer?.types?.includes('Files')) return;
  e.preventDefault();
});
window.addEventListener('dragleave', (e) => {
  if (state.view !== 'chat') return;
  if (!e.dataTransfer?.types?.includes('Files')) return;
  dragDepth = Math.max(0, dragDepth - 1);
  if (dragDepth === 0) dropOverlayEl.classList.add('hidden');
});
window.addEventListener('drop', async (e) => {
  dragDepth = 0;
  dropOverlayEl.classList.add('hidden');
  if (state.view !== 'chat') return;
  if (!e.dataTransfer?.files?.length) return;
  e.preventDefault();
  for (const file of e.dataTransfer.files) {
    if (file.size > 25 * 1024 * 1024) {
      toast(state.lang === 'en' ? `${file.name} exceeds the 25 MB limit.` : `${file.name} 超过单文件 25 MB 限制`, true);
      continue;
    }
    const fname = file.name || `upload-${Date.now()}`;
    const isImg = Boolean((file.type && file.type.startsWith('image/')) || /\.(png|jpe?g|gif|webp|bmp|svg)$/i.test(fname));
    const previewUrl = isImg ? URL.createObjectURL(file) : '';
    const abortCtrl = new AbortController();
    const tempItem = { id: `tmp-${Date.now()}`, name: fname, isImage: isImg, previewUrl, uploading: true, percent: 5, abortCtrl };
    state.attachments.push(tempItem);
    renderAttachments();
    try {
      const res = await api.uploadFile({
        file,
        conversationId: identity.getConversationId(),
        filename: fname,
        signal: abortCtrl.signal,
        onProgress: ({ percent }) => { tempItem.percent = percent; renderAttachments(); },
      });
      tempItem.uploading = false;
      tempItem.abortCtrl = null;
      tempItem.percent = 100;
      tempItem.id = res?.id || res?.fileId || fname;
      tempItem.path = res?.path || res?.relPath;
      tempItem.name = res?.name || fname;
      renderAttachments();
    } catch (err) {
      state.attachments = state.attachments.filter((x) => x !== tempItem);
      if (previewUrl && previewUrl.startsWith('blob:')) { try { URL.revokeObjectURL(previewUrl); } catch {} }
      renderAttachments();
      if (err?.code === 'ABORTED') toast(state.lang === 'en' ? 'Upload cancelled' : '已取消上传');
      else toast(describeApiError(err), true);
    }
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

let welcomeModalShown = false;
function openFirstVisitWelcomeModal() {
  if (welcomeModalShown) return;
  welcomeModalShown = true;
  const en = state.lang === 'en';
  const tw = state.lang === 'zh-TW';
  openModal(
    en ? 'Welcome to MioAgent' : (tw ? '歡迎使用 MioAgent' : '欢迎使用 MioAgent'),
    h(
      'div',
      { class: 'list-stack', style: { gap: '16px' } },
      h('p', {
        class: 'muted-note',
        style: { margin: '0', lineHeight: '1.65', fontSize: '14px' },
        text: en
          ? 'Sign in to sync conversations and settings across devices, or try all core features instantly as a guest.'
          : (tw
            ? '登入帳號可跨裝置保存對話與設定；也可以免登入直接試用全部基礎功能。'
            : '登录账号可跨设备保存对话与配置；也可以免登录直接体验全部基础功能。'),
      }),
      h(
        'div',
        { class: 'field-row', style: { justifyContent: 'flex-end', gap: '10px', flexWrap: 'wrap' } },
        h(
          'button',
          {
            type: 'button',
            class: 'btn',
            onClick: async () => {
              try {
                const gr = await fetch('/api/auth/guest', { method: 'POST', credentials: 'same-origin' });
                const gd = await gr.json().catch(() => ({}));
                if (gd?.ok && gd.sessionToken) identity.setSessionToken(gd.sessionToken);
                await refreshAuthState(false);
                closeModal();
                toast(en ? 'Entered trial mode' : (tw ? '已進入試用模式' : '已进入试用模式'));
              } catch (err) {
                toast(describeApiError(err), true);
              }
            },
          },
          en ? 'Try Now' : (tw ? '立即試用' : '立即试用'),
        ),
        h(
          'button',
          {
            type: 'button',
            class: 'btn btn-primary',
            onClick: () => { window.location.href = '/login'; },
          },
          en ? 'Sign In / Register' : (tw ? '去登入 / 註冊' : '去登录 / 注册'),
        ),
      ),
    ),
  );
}

async function refreshAuthState(openGateIfUnauthed = false) {
  try {
    const tok = identity.getSessionToken();
    const r = await fetch('/api/auth/me', {
      credentials: 'same-origin',
      headers: tok ? { 'X-Session-Token': tok } : {},
    });
    const data = await r.json();
    if (data && data.ok && data.authenticated) {
      state.auth = { authenticated: true, mode: data.mode, userId: data.userId, username: data.username || data.user?.username || '', ipHash: data.ipHash };
      if (data.quota) state.quota = data.quota;
      if (data.userId && data.userId !== identity.getUserId()) identity.switchUser(data.userId);
      if (data.preferences) applyBackendPreferences(data.preferences);
      renderSidebar();
      void connectControlWs();
      return true;
    }
    state.auth = { authenticated: false, mode: 'none', userId: null };
    if (openGateIfUnauthed) {
      openFirstVisitWelcomeModal();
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
