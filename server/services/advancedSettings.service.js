"use strict";

/**
 * Advanced Settings catalog for the Automation Control Center.
 *
 * Reads existing control-plane, Gemini, queue, and environment state.
 * Writes only through the existing control-plane and Gemini stores.
 * Does not create a second configuration system and does not store secrets in responses.
 */

const os = require("os");
const geminiApi = require("./gemini/geminiApi.service");
const acc = require("./automationControlCenter.service");
const { getAutomationFlags, canRunAutomationWorkers, canStartMonitoringScheduler, canRunProductionPipeline, canAutoDraft, isAutoPublishBlocked } = require("../config/automationFlags");
const {
  getControlPlaneSnapshot,
  CAPABILITY_KEYS,
  writeOperationalLimits,
  resolveMonitoringTimeoutMs,
  resolveMonitoringMaxBytes,
  resolveQueueJobOptions,
  resolveNotificationRetryAttempts,
  readOperationalState,
  SCHEDULER_INTERVAL_OPTIONS,
  OPERATIONAL_BOUNDS
} = require("../config/automationControlPlane");
const { getTelegramConfigStatus } = require("./updates/telegramNotifier");
const { isUpdateSchedulerActive, getIntervalMinutes, syncSchedulerInterval, getSchedulerRuntimeState } = require("./updates/updateScheduler");
const { recordControlAudit, SECURITY_EVENT_TYPES } = require("./updates/monitoringSecurityAudit");
const { SCHEDULER_LOCK_KEY } = require("./updates/schedulerLeadership");

const ACCESS = Object.freeze({
  EDITABLE: "EDITABLE",
  READ_ONLY: "READ ONLY",
  LOCKED: "LOCKED",
  NOT_CONFIGURED: "NOT CONFIGURED",
  UNAVAILABLE: "UNAVAILABLE"
});

const SECTIONS = Object.freeze([
  {
    id: "master",
    title: "Master Automation",
    summary: "Master execution, Emergency Stop, and Dry Run. These are the same switches as the Automation control. This page does not turn LIVE mode on.",
    controlsHref: "/admin/automation-control-center/controls#accControlsMeta"
  },
  {
    id: "monitoring",
    title: "Monitoring Settings",
    summary: "The Monitoring switch, fetch timeout, response size, and site-check retry. The scheduler cycle interval is edited with Scheduler in Advanced / System Health. The same value is shown here and is not a second timer.",
    controlsHref: "/admin/automation-control-center/controls#accSettingsMonitoring"
  },
  {
    id: "approval",
    title: "Approval Settings",
    summary: "Admin YES or NO stays mandatory. Auto-Publish stays locked OFF. There is no extra approval switch.",
    controlsHref: "/admin/automation-control-center/controls#accSettingsApproval"
  },
  {
    id: "gemini",
    title: "AI / Gemini Settings",
    summary: "Gemini API, model, PDF and image limits, and the AI Draft switch from the Controls page. Admin YES is still required. Nothing here publishes a page.",
    controlsHref: "/admin/automation-control-center/controls#accSettingsGemini"
  },
  {
    id: "recruitment",
    title: "Recruitment Settings",
    summary: "Recruitment Pipeline and duplicate prevention. Draft processing is the AI Draft switch in AI / Gemini Settings. Site-check retry stays in Monitoring Settings.",
    controlsHref: "/admin/automation-control-center/controls#accSettingsRecruitment"
  },
  {
    id: "notification",
    title: "Notification Settings",
    summary: "Notification Gateway, Telegram, delivery retry, and the bot values stored in the server environment. Saving does not send a message.",
    controlsHref: "/admin/automation-control-center/controls#accSettingsNotification"
  },
  {
    id: "health",
    title: "Advanced / System Health",
    summary: "Scheduler, Live Crawler, Worker, and the BullMQ pause switch. These match the Advanced section on the Controls page. Redis status and job counts are in System & Backend Health.",
    controlsHref: "/admin/automation-control-center/controls#accSettingsAdvanced"
  },
  {
    id: "system",
    title: "System & Backend Health",
    summary: "Redis, queue counts, worker and scheduler status, performance, and logs. These are readings. They are not a second set of controls.",
    controlsHref: "/admin/automation-control-center/controls#accSettingsAdvanced"
  }
]);

const GROUP_ORDER = Object.freeze({
  master: ["Master execution", "Emergency Stop", "Dry Run"],
  monitoring: ["Monitoring", "Fetch limits", "Queue retry and backoff", "Cycle interval", "Sources", "Locked safety"],
  approval: ["Manual approval", "Auto-Publish"],
  gemini: ["Gemini API", "Model", "PDF and image", "Request limits", "Gemini processing", "Usage"],
  recruitment: ["Recruitment Pipeline", "Duplicate prevention", "Processing", "History"],
  notification: ["Telegram and gateway", "Bot configuration", "Delivery"],
  health: ["Scheduler", "Live Crawler", "Worker", "BullMQ"],
  system: ["Redis", "BullMQ", "Worker", "Scheduler", "Performance", "Logs"]
});

const EFFECT_BY_RUNTIME = Object.freeze({
  "running-timer": "Running scheduler के अगले cycle पर लगता है. नया cycle तुरंत start नहीं होता.",
  "next-monitoring-get": "अगली monitoring GET पर लगता है. यह save कोई website check नहीं चलाती.",
  "next-site-check-job": "अगली नई site-check job पर लगता है. जो job पहले से queue में है, वह नहीं बदलती.",
  "next-gemini-request": "अगली Gemini request पर लगता है. यह save Gemini को call नहीं करती.",
  "next-notification-delivery": "अगली delivery पर लगता है. यह save Telegram message नहीं भेजती.",
  "process-start": "यह value process start पर पढ़ी जा चुकी है. इस page से बदलने पर running process नहीं बदलता."
});

const OPERATIONAL_SAVED_KEYS = Object.freeze({
  "backend.scheduler.interval": "schedulerIntervalMinutes",
  "monitoring.checkInterval": "schedulerIntervalMinutes",
  "monitoring.requestTimeout": "monitoringTimeoutMs",
  "monitoring.maxResponse": "maxResponseBytes",
  "limits.monitoringResponse": "maxResponseBytes",
  "limits.queueAttempts": "queueAttempts",
  "monitoring.retryAttempts": "queueAttempts",
  "limits.queueBackoff": "queueBackoffMs",
  "notification.deliveryRetry": "notificationRetryAttempts"
});

function g(section, group, description, effect, extra) {
  return { section, group, description, effect, ...(extra || {}) };
}

const GUIDE = Object.freeze({
  "security.master": g("master", "Master execution", "पूरी automation की ON/OFF अनुमति. बाकी controls अपने आप ON नहीं होते. Auto-Publish locked रहता है.", "Save के तुरंत बाद execution permission बदलती है. यह page LIVE mode ON नहीं करती. Monitoring, Gemini, और Telegram अपने आप start नहीं होते."),
  "security.emergencyStop": g("master", "Emergency Stop", "चालू काम रोकने का emergency switch. हटाने के बाद Master अपने आप ON नहीं होता.", "Save के तुरंत बाद लगता है. Emergency Stop ON होने पर execution रुकती है और mode DORMANT हो जाता है."),
  "security.dryRun": g("master", "Dry Run", "सिर्फ जाँच और detect तक सीमित mode. Telegram message और publish नहीं होते.", "Save के तुरंत बाद mode DRY_RUN या DORMANT होता है. LIVE mode यहाँ से ON नहीं होता."),

  "monitoring.enabled": g("monitoring", "Monitoring", "Official sources की monitoring की अनुमति. ON करने से तुरंत कोई website check start नहीं होती.", "Save के तुरंत बाद Monitoring की permission बदलती है. Fetch तभी होता है जब Scheduler और Live Crawler भी अनुमति दें."),
  "monitoring.requestTimeout": g("monitoring", "Fetch limits", "एक monitoring जाँच कितनी देर तक website का जवाब इंतज़ार करेगी. Source की अपनी सीमा इससे छोटी हो सकती है, 25 सेकंड से बड़ी नहीं.", "अगली monitoring GET पर लगता है. यह save कोई जाँच नहीं चलाती. Restart ज़रूरी नहीं."),
  "monitoring.maxResponse": g("monitoring", "Fetch limits", "एक monitoring जवाब कितने bytes तक पढ़ा जाएगा. किसी source की अपनी सीमा इससे छोटी हो सकती है.", "अगली monitoring response पर लगता है. यह save कोई download नहीं करती. Restart ज़रूरी नहीं."),
  "limits.queueAttempts": g("monitoring", "Queue retry and backoff", "नई site-check job असफल होने पर कितनी बार फिर कोशिश होगी. Recruitment की अलग retry setting नहीं है.", "अगली नई site-check job पर लगता है. Queue में पहले से मौजूद job नहीं बदलती. यह save नई job नहीं जोड़ती."),
  "limits.queueBackoff": g("monitoring", "Queue retry and backoff", "site-check की दो कोशिशों के बीच इंतज़ार, milliseconds में. इंतज़ार हर कोशिश पर बढ़ता है.", "अगली नई site-check job पर लगता है. पुरानी jobs का इंतज़ार नहीं बदलता. यह save नई job नहीं जोड़ती."),
  "monitoring.retryAttempts": g("monitoring", "Queue retry and backoff", "यही संख्या Queue retry attempts है. इसे यहाँ दूसरी बार edit नहीं किया जाता.", "Queue retry attempts वाली अगली नई site-check job पर लगता है.", { mirrorOf: "limits.queueAttempts", visible: false }),
  "monitoring.checkInterval": g("monitoring", "Cycle interval", "Scheduler कितने मिनट बाद अगली monitoring जाँच जगाएगा. यह अलग timer नहीं है. बदलाव Advanced / System Health के Cycle interval में करें.", "Running scheduler के अगले cycle पर लगता है. नया cycle तुरंत start नहीं होता.", { mirrorOf: "backend.scheduler.interval" }),
  "monitoring.approvedSources": g("monitoring", "Sources", "कितने official sources चालू हैं. सूची Monitoring page पर बदलती है, यहाँ नहीं.", "यह गिनती है. Sources का बदलाव Monitoring page पर save होता है."),
  "monitoring.failedRetry": g("monitoring", "Sources", "यहाँ से failed source दोबारा जाँचने का बटन नहीं है, क्योंकि वह official website को छूएगा.", "यह action उपलब्ध नहीं है. जान-बूझकर जाँच के लिए Monitoring page खोलें."),
  "monitoring.logs": g("system", "Logs", "Monitoring की audit entries वही Logs page पर हैं.", "Logs पहले से रिकॉर्ड हैं. यह पंक्ति उन्हें नहीं बदलती.", { mirrorOf: "logs.monitoring", visible: false }),
  "security.domainRestriction": g("monitoring", "Locked safety", "सिर्फ approved official websites जाँची जाती हैं. यह नियम बंद नहीं हो सकता.", "हमेशा लागू है. इस page से बदलता नहीं."),
  "security.getOnly": g("monitoring", "Locked safety", "Monitoring सिर्फ GET request करती है. Login, form, या CAPTCHA bypass नहीं है.", "हमेशा लागू है. इस page से बदलता नहीं."),
  "limits.monitoringResponse": g("monitoring", "Fetch limits", "यही सीमा Maximum response size है. दूसरी limit नहीं है.", "Maximum response size वाली अगली monitoring response पर लगता है.", { mirrorOf: "monitoring.maxResponse", visible: false }),

  "security.manualApproval": g("approval", "Manual approval", "Admin का YES या NO ज़रूरी है. Gemini processing और publish इस कदम को छोड़ नहीं सकते.", "हमेशा लागू है. यह locked है और बदलता नहीं."),
  "security.autoPublish": g("approval", "Auto-Publish", "Pages अपने आप publish नहीं होतीं. इंसान को publish करना होता है.", "हमेशा locked OFF है. ON करने का कोई रास्ता इस page पर नहीं है."),

  "gemini.apiEnabled": g("gemini", "Gemini API", "Gemini API का saved switch. ON होने पर भी Admin YES के बिना processing नहीं चलती.", "Save के तुरंत बाद अगली Gemini request इस switch को देखती है. यह save request नहीं भेजती और publish नहीं करती."),
  "gemini.apiKey": g("gemini", "Gemini API", "Gemini की saved key. मौजूदा key यहाँ पूरी नहीं दिखती. खाली value save नहीं होती.", "नई key save होते ही बाद की Gemini request उसी key का इस्तेमाल करती है. Connection status reset होता है. यह save request नहीं भेजती."),
  "gemini.connectionTest": g("gemini", "Gemini API", "Confirm करने के बाद एक असली Gemini request जाती है. Telegram या publish नहीं होता.", "Confirm के बाद एक बार चलता है. अपने आप नहीं चलता. कोई setting save नहीं होती."),
  "gemini.model": g("gemini", "Model", "अगली Gemini request कौन सा model इस्तेमाल करेगी.", "अगली Gemini request पर लगता है. यह save request नहीं भेजती. Restart ज़रूरी नहीं."),
  "gemini.pdfEnabled": g("gemini", "PDF and image", "PDF से text निकालने की अनुमति. बंद होने पर PDF extract नहीं होगा.", "अगली Gemini file check पर लगता है. यह save कोई file नहीं भेजती."),
  "gemini.imageEnabled": g("gemini", "PDF and image", "Image से text निकालने की अनुमति. बंद होने पर image extract नहीं होगा.", "अगली Gemini file check पर लगता है. यह save कोई file नहीं भेजती."),
  "gemini.maxFileMb": g("gemini", "Request limits", "Gemini को भेजी जाने वाली file की अधिकतम size, MB में.", "अगली file check पर लगता है. इससे बड़ी file reject होगी. यह save कोई file नहीं भेजती."),
  "gemini.timeoutMs": g("gemini", "Request limits", "एक Gemini request कितने milliseconds तक इंतज़ार करेगी.", "अगली Gemini request पर लगता है. यह save Gemini को call नहीं करती."),
  "gemini.temperature": g("gemini", "Request limits", "Gemini के जवाब की variation. 0 सबसे स्थिर, 1 सबसे ज़्यादा variation. सिर्फ एक decimal.", "अगली Gemini request पर लगता है. यह save Gemini को call नहीं करती."),
  "gemini.usage": g("gemini", "Usage", "हाल की Gemini log पंक्तियों की गिनती. इसमें secret values नहीं होतीं.", "यह इतिहास है. बदलने की setting नहीं है."),
  "recruitment.aiDraft": g("gemini", "Gemini processing", "Controls page का AI Draft switch. यही Gemini processing की अनुमति है. Admin YES अभी भी ज़रूरी है.", "Save के तुरंत बाद draft permission बदलती है. अपने आप publish नहीं होता."),
  "recruitment.draftCreation": g("gemini", "Gemini processing", "AI Draft असल में चालू है या नहीं. यह अलग switch नहीं है. ऊपर वाला AI Draft Processing ही असली control है.", "AI Draft Processing और उसके gates से बनता है. इसे अलग से save नहीं किया जाता."),

  "recruitment.pipeline": g("recruitment", "Recruitment Pipeline", "Recruitment matching की अनुमति. एक recruitment की एक canonical page रहती है. Admin YES नहीं हटता.", "Save के तुरंत बाद pipeline permission बदलती है. Publish नहीं होता."),
  "recruitment.duplicateDetection": g("recruitment", "Duplicate prevention", "दोहरी entries पकड़ने की जाँच चालू रहती है. इसे बंद करने का switch नहीं है.", "हमेशा ON है. इस page से बदलता नहीं."),
  "recruitment.matching": g("recruitment", "Recruitment Pipeline", "Pipeline की प्रभावी स्थिति. असली switch Recruitment Pipeline है.", "Recruitment Pipeline और उसके gates से बनती है. अलग save नहीं है."),
  "recruitment.retryFailed": g("recruitment", "Processing", "Recruitment processing को यहाँ से दोबारा चलाने का API नहीं है. Site-check की retry Monitoring Settings में है.", "यह action उपलब्ध नहीं है. Worker दोबारा चलाए बिना failed processing retry नहीं होती."),
  "recruitment.history": g("recruitment", "History", "Processing का इतिहास audit logs में है. यह page उसे नहीं लिखती.", "पुरानी entries जानकारी के लिए हैं. बदलाव तुरंत कोई processing start नहीं करता."),

  "notification.gateway": g("notification", "Telegram and gateway", "Notification भेजने का मुख्य द्वार. Gateway OFF हो तो Telegram message नहीं जाता.", "Save के तुरंत बाद अगली delivery इस switch को देखती है. यह save message नहीं भेजती."),
  "notification.telegram": g("notification", "Telegram and gateway", "Telegram channel की अनुमति. Gateway ON और bot configuration भी चाहिए. Dry Run और Emergency Stop message रोकते हैं.", "Save के तुरंत बाद अगली delivery इस switch को देखती है. यह save test message नहीं भेजती."),
  "notification.botToken": g("notification", "Bot configuration", "Telegram bot token server environment में रहता है. यहाँ सिर्फ छिपा हुआ हिस्सा दिखता है.", "Process start पर पढ़ा जाता है. इस page से बदलता नहीं. Environment बदलने के बाद restart ज़रूरी है.", { restart: "Yes. The token is read from the server environment. This page cannot replace it." }),
  "notification.chatId": g("notification", "Bot configuration", "Telegram chat ID server environment में रहता है. पूरी ID यहाँ नहीं दिखती.", "Process start पर पढ़ा जाता है. इस page से बदलता नहीं. Environment बदलने के बाद restart ज़रूरी है.", { restart: "Yes. The chat ID is read from the server environment. This page cannot replace it." }),
  "notification.testMessage": g("notification", "Delivery", "Test message एक असली Telegram message भेजता. यह page उसे नहीं भेजती.", "यह action उपलब्ध नहीं है. कोई message नहीं जाता."),
  "notification.deliveryRetry": g("notification", "Delivery", "एक Telegram delivery असफल हो तो कितनी बार फिर कोशिश होगी.", "अगली असली delivery पर लगता है. यह save कोई message नहीं भेजती. Restart ज़रूरी नहीं."),
  "notification.failedQueue": g("notification", "Delivery", "असफल messages की अलग queue इस system में नहीं है.", "देखने या बदलने के लिए कोई queue उपलब्ध नहीं है."),
  "notification.logs": g("notification", "Delivery", "Delivery का रिकॉर्ड वही audit Logs page पर है.", "पुरानी entries जानकारी के लिए हैं. यह पंक्ति message नहीं भेजती."),

  "backend.scheduler.activation": g("health", "Scheduler", "Scheduler को monitoring cycle चलाने की अनुमति. ON करने से तुरंत cycle start नहीं होती.", "Save के तुरंत बाद scheduler की permission बदलती है. Live checks के लिए Live Crawler भी ON होना चाहिए."),
  "backend.scheduler.interval": g("health", "Scheduler", "कितने मिनट बाद Monitoring Bot की अगली जाँच शुरू होगी. 10, 15, या 30 मिनट. यह एक ही scheduler timer है.", "Running scheduler के अगले cycle पर लगता है. नया cycle तुरंत start नहीं होता और दूसरा scheduler start नहीं होता. Restart ज़रूरी नहीं."),
  "monitoring.liveCrawler": g("health", "Live Crawler", "LIVE fetch की अनुमति. Unapproved websites और GET के अलावा requests बंद रहती हैं.", "Save के तुरंत बाद crawler permission बदलती है. Monitoring और Scheduler भी ON होने चाहिए."),
  "backend.worker.activation": g("health", "Worker", "Worker को queued jobs संभालने की अनुमति. यह worker process को restart नहीं करता.", "Save के तुरंत बाद worker permission बदलती है. Process अपने आप restart नहीं होता."),
  "backend.queues.paused": g("health", "BullMQ", "site-check और heavy-task queues को रोकना या फिर चलाना. Jobs डिलीट नहीं होतीं.", "Redis तैयार हो तो save के तुरंत बाद queues रुकती या चलती हैं. Monitoring अपने आप ON नहीं होता."),

  "backend.redis.status": g("system", "Redis", "Redis अभी connected है या नहीं. Password नहीं दिखता.", "यह live स्थिति है. इसे save नहीं किया जाता."),
  "backend.redis.version": g("system", "Redis", "Redis की version, जब connection तैयार हो.", "यह reading है. इसे save नहीं किया जाता."),
  "backend.redis.host": g("system", "Redis", "Redis का host. यह server environment में है.", "Process start पर पढ़ा जाता है. Environment बदलने के बाद restart ज़रूरी है.", { restart: "Yes. REDIS_HOST is read when the process starts." }),
  "backend.redis.port": g("system", "Redis", "Redis का port. यह server environment में है.", "Process start पर पढ़ा जाता है. Environment बदलने के बाद restart ज़रूरी है.", { restart: "Yes. REDIS_PORT is read when the process starts." }),
  "backend.redis.test": g("system", "Redis", "सिर्फ PING भेजता है. Setting नहीं बदलता और monitoring start नहीं करता.", "बटन दबाने पर एक बार चलता है. Configuration वही रहती है."),
  "backend.queues.waiting": g("system", "BullMQ", "Queue में इंतज़ार कर रही jobs की गिनती.", "यह live गिनती है. इसे save नहीं किया जाता."),
  "backend.queues.active": g("system", "BullMQ", "अभी चल रही jobs की गिनती.", "यह live गिनती है. इसे save नहीं किया जाता."),
  "backend.queues.failed": g("system", "BullMQ", "असफल jobs की गिनती. Job की अंदरूनी details यहाँ नहीं खुलतीं.", "यह live गिनती है. इसे save नहीं किया जाता."),
  "backend.worker.status": g("system", "Worker", "Worker को असल में काम करने की अनुमति है या नहीं. यह Master, Monitoring, Live Crawler, और Worker switch से बनती है.", "Switches बदलते ही यह स्थिति बदलती है. यह अलग switch नहीं है."),
  "backend.worker.activity": g("system", "Worker", "अभी active jobs की गिनती.", "यह live गिनती है. Worker process यहाँ से restart नहीं होता."),
  "backend.worker.restart": g("system", "Worker", "Worker process को इस page से restart करने का API नहीं है.", "यह action उपलब्ध नहीं है. Process manager से restart होता है."),
  "backend.scheduler.status": g("system", "Scheduler", "इस process में scheduler timer चल रहा है या नहीं.", "यह live स्थिति है. Cycle interval बदलने से नया scheduler start नहीं होता."),
  "backend.scheduler.lastRun": g("system", "Scheduler", "Scheduler आखिरी बार कब चला, यह admin API पर उपलब्ध नहीं है.", "दिखाने के लिए कोई saved time उपलब्ध नहीं है."),
  "backend.scheduler.nextRun": g("system", "Scheduler", "अगली बार scheduler कब चलेगा, यह admin API पर उपलब्ध नहीं है.", "Exact अगला tick process की memory में रहता है और इस page पर नहीं आता."),
  "backend.scheduler.lock": g("system", "Scheduler", "Scheduler lock किसी process के पास है या नहीं. Owner की identity नहीं दिखती.", "यह Redis की live स्थिति है. यह page lock लेती या छोड़ती नहीं."),
  "limits.concurrency": g("system", "Performance", "एक साथ कितनी jobs worker संभाल सकता है. यह process start पर तय हो चुका है.", "Worker start पर पढ़ा जाता है. यहाँ save करने से चल रहा worker नहीं बदलता. Restart ज़रूरी है."),
  "limits.jobTimeout": g("system", "Performance", "Job का timeout और worker lock process start पर तय रहते हैं. बदलने का runtime control नहीं है.", "Process start पर तय होता है. इस page से बदलता नहीं."),
  "limits.apiRate": g("system", "Performance", "API rate limit process start पर लग चुकी है.", "Process start पर पढ़ी जाती है. यहाँ का नंबर save करने से चल रही limit नहीं बदलती. Restart ज़रूरी है."),
  "limits.logRetention": g("system", "Performance", "कितने दिन पुरानी rows scheduler रिपोर्ट करता है. Logs डिलीट नहीं होतीं.", "Process start पर पढ़ा जाता है. इस page से logs डिलीट नहीं होतीं. Restart के बाद नई environment value पढ़ी जाती है."),
  "limits.cpuMemory": g("system", "Performance", "इस process की CPU और memory की live स्थिति.", "यह reading है. कोई setting नहीं है."),
  "limits.dbPool": g("system", "Performance", "Database host, port, और pool size. Username और password नहीं दिखते.", "Process environment से आता है. इस page से बदलता नहीं."),
  "security.auditLogs": g("system", "Logs", "Audit entries जोड़ती रहती हैं. यह page उन्हें edit नहीं करती.", "पुरानी entries जानकारी के लिए हैं."),
  "security.changeHistory": g("system", "Logs", "इस page की saves audit log में admin, समय, और result के साथ दर्ज होती हैं. Secret values दर्ज नहीं होतीं.", "Save के बाद अगली audit entry बनती है. पुरानी entry बदलती नहीं."),
  "logs.system": g("system", "Logs", "System audit के लिए वही Logs page.", "Logs जानकारी के लिए हैं. यह पंक्ति उन्हें नहीं बदलती."),
  "logs.monitoring": g("system", "Logs", "Monitoring की audit entries.", "Logs जानकारी के लिए हैं. यह पंक्ति जाँच start नहीं करती."),
  "logs.worker": g("system", "Logs", "Worker failures, जब worker उन्हें दर्ज करे.", "Logs जानकारी के लिए हैं."),
  "logs.scheduler": g("system", "Logs", "Scheduler failures, जब वे दर्ज हों.", "Logs जानकारी के लिए हैं."),
  "logs.gemini": g("system", "Logs", "Gemini usage की वही गिनती जो AI / Gemini Settings में है.", "यह इतिहास है. दूसरी usage setting नहीं है.", { mirrorOf: "gemini.usage", visible: false }),
  "logs.telegram": g("system", "Logs", "Telegram delivery का audit record. यह पंक्ति message नहीं भेजती.", "Logs जानकारी के लिए हैं."),
  "logs.failedJobs": g("system", "Logs", "BullMQ की असफल jobs की गिनती.", "यह live गिनती है. Job payload यहाँ नहीं खुलता."),
  "logs.errors": g("system", "Logs", "Error rows के लिए Logs page. Secrets शामिल नहीं हैं.", "Logs जानकारी के लिए हैं."),
  "logs.diagnostic": g("system", "Logs", "इस page पर पहले से लोड data से report बनती है. कोई बाहरी service दोबारा call नहीं होती और कोई setting नहीं बदलती.", "बटन दबाने पर browser में report बनती है. Server configuration वही रहती है.")
});

const MSG = Object.freeze({
  range: "यह value allowed range में नहीं है.",
  required: "यह field भरना जरूरी है.",
  dependencyRedis: "इस setting को ON करने से पहले Redis connection आवश्यक है.",
  unsafeStop: "इस बदलाव से background processing रुक सकती है.",
  valid: "Configuration valid है.",
  format: "कृपया सही numeric value भरें."
});

const OPERATIONAL_FIELDS = Object.freeze({
  "backend.scheduler.interval": "schedulerIntervalMinutes",
  "monitoring.requestTimeout": "monitoringTimeoutMs",
  "monitoring.maxResponse": "maxResponseBytes",
  "limits.queueAttempts": "queueAttempts",
  "limits.queueBackoff": "queueBackoffMs",
  "notification.deliveryRetry": "notificationRetryAttempts"
});

const CONTROL_FIELDS = Object.freeze({
  "monitoring.enabled": {
    input: "productionMonitoringEnabled",
    flag: "PRODUCTION_MONITORING_ENABLED",
    needs: ["execution", "monitoring-self"]
  },
  "monitoring.liveCrawler": {
    input: "liveCrawlerEnabled",
    flag: "LIVE_CRAWLER_ENABLED",
    needs: ["execution", "PRODUCTION_MONITORING_ENABLED", "SCHEDULER_ACTIVATION_ENABLED"]
  },
  "backend.scheduler.activation": {
    input: "schedulerEnabled",
    flag: "SCHEDULER_ACTIVATION_ENABLED",
    needs: ["execution", "PRODUCTION_MONITORING_ENABLED"]
  },
  "backend.worker.activation": {
    input: "workerEnabled",
    flag: "WORKER_ACTIVATION_ENABLED",
    needs: ["execution", "PRODUCTION_MONITORING_ENABLED", "LIVE_CRAWLER_ENABLED"]
  },
  "recruitment.pipeline": {
    input: "recruitmentPipelineEnabled",
    flag: "RECRUITMENT_PIPELINE_ENABLED",
    needs: ["execution", "PRODUCTION_MONITORING_ENABLED", "LIVE_CRAWLER_ENABLED", "WORKER_ACTIVATION_ENABLED"]
  },
  "recruitment.aiDraft": {
    input: "autoDraftEnabled",
    flag: "AUTO_DRAFT_ENABLED",
    needs: ["execution", "PRODUCTION_MONITORING_ENABLED", "LIVE_CRAWLER_ENABLED", "WORKER_ACTIVATION_ENABLED", "RECRUITMENT_PIPELINE_ENABLED"]
  },
  "notification.gateway": {
    input: "notificationGatewayEnabled",
    flag: "NOTIFICATION_GATEWAY_ENABLED",
    needs: []
  },
  "notification.telegram": {
    input: "telegramEnabled",
    flag: "TELEGRAM_DELIVERY_ENABLED",
    needs: ["execution", "NOTIFICATION_GATEWAY_ENABLED", "telegram-config"]
  },
  "security.master": { input: "masterEnabled", flag: "AUTOMATION_MASTER_ENABLED", needs: ["master-clear"] },
  "security.emergencyStop": { input: "emergencyStop", flag: null, needs: [] },
  "security.dryRun": { input: "dryRunEnabled", flag: null, needs: ["dry-run-clear"] }
});

const NEED_LABELS = Object.freeze({
  execution: "Master execution permission",
  PRODUCTION_MONITORING_ENABLED: "Monitoring",
  SCHEDULER_ACTIVATION_ENABLED: "Scheduler",
  LIVE_CRAWLER_ENABLED: "Live Crawler",
  WORKER_ACTIVATION_ENABLED: "Worker",
  RECRUITMENT_PIPELINE_ENABLED: "Recruitment Pipeline",
  NOTIFICATION_GATEWAY_ENABLED: "Notification Gateway",
  "telegram-config": "valid Telegram bot token and chat ID in the server environment",
  "master-clear": "Emergency Stop cleared",
  "dry-run-clear": "Emergency Stop cleared"
});

const inflight = new Set();

function fail(statusCode, code, message, extra) {
  const err = new Error(message);
  err.statusCode = statusCode;
  err.code = code;
  if (extra && typeof extra === "object") Object.assign(err, extra);
  return err;
}

function maskTail(value) {
  const text = String(value || "");
  if (!text) return "";
  if (text.length <= 4) return "••••";
  return `••••${text.slice(-4)}`;
}

function onOff(value) {
  return value === true ? "ON" : "OFF";
}

function envInt(name, fallback) {
  const raw = parseInt(process.env[name] || "", 10);
  return Number.isFinite(raw) ? raw : fallback;
}

function schedulerIntervalMinutes() {
  return getIntervalMinutes();
}

function maxResponseBytes() {
  return resolveMonitoringMaxBytes();
}

function field(spec) {
  const access = spec.access;
  return {
    id: spec.id,
    section: spec.section,
    label: spec.label,
    description: spec.description || "",
    access,
    accessReason: spec.accessReason || "",
    fieldType: spec.fieldType,
    currentValue: spec.currentValue == null ? null : spec.currentValue,
    displayValue: spec.displayValue == null ? "—" : String(spec.displayValue),
    allowedText: spec.allowedText || "",
    min: spec.min == null ? null : spec.min,
    max: spec.max == null ? null : spec.max,
    step: spec.step == null ? null : spec.step,
    options: Array.isArray(spec.options) ? spec.options : null,
    suffix: spec.suffix || "",
    runtimeEffect: spec.runtimeEffect || "",
    highImpact: spec.highImpact === true,
    impact: spec.impact || "",
    api: spec.api || null,
    href: spec.href || null,
    details: spec.details || "",
    validationStatus: access === ACCESS.EDITABLE ? MSG.valid : spec.accessReason || ""
  };
}

function controlApi() {
  return { method: "PUT", path: "/api/admin/automation-control-center/advanced-settings" };
}

function defaultRestart(row) {
  if (row.runtimeEffect === "process-start") {
    return "Yes. The running process keeps the value it already started with.";
  }
  if (row.access === ACCESS.EDITABLE && row.fieldType !== "action") {
    return "No. Restart is not required.";
  }
  return "Not applicable. This page cannot change this value.";
}

function groupRank(sectionId, group) {
  const order = GROUP_ORDER[sectionId] || [];
  const index = order.indexOf(group);
  return index === -1 ? order.length + 1 : index;
}

function runningSchedulerMinutes() {
  try {
    const state = getSchedulerRuntimeState();
    if (state && state.timerInstalled && Number.isFinite(state.activeIntervalMs)) {
      return Math.round(state.activeIntervalMs / 60000);
    }
  } catch {
    return null;
  }
  return null;
}

function arrange(fields) {
  const savedOperational = readOperationalState();
  const runningMinutes = runningSchedulerMinutes();
  const sectionById = new Map(SECTIONS.map((section) => [section.id, section]));
  const placed = fields.map((row, index) => {
    const guide = GUIDE[row.id] || {};
    const sectionId = guide.section || (sectionById.has(row.section) ? row.section : "system");
    const section = sectionById.get(sectionId);
    const next = {
      ...row,
      section: sectionId,
      group: guide.group || "",
      relatedControl: section ? section.title : sectionId,
      controlsHref: section ? section.controlsHref || "" : "",
      description: guide.description || row.description || "",
      effect: guide.effect || EFFECT_BY_RUNTIME[row.runtimeEffect] || "यह जानकारी है. अलग से save नहीं होती.",
      restart: guide.restart || defaultRestart(row),
      mirrorOf: guide.mirrorOf || "",
      visible: guide.visible !== false,
      savedDisplay: row.displayValue,
      _index: index
    };
    const savedKey = OPERATIONAL_SAVED_KEYS[row.id];
    if (savedKey) {
      next.savedDisplay = savedOperational[savedKey] == null ? `Not saved · using ${row.displayValue}` : row.displayValue;
    }
    if ((row.id === "backend.scheduler.interval" || row.id === "monitoring.checkInterval") && runningMinutes != null && runningMinutes !== row.currentValue) {
      next.displayValue = `${runningMinutes} minutes`;
      next.effect = `Running timer अभी ${runningMinutes} minutes पर है. Saved interval अगली apply पर लगेगा. नया cycle तुरंत start नहीं होता. Restart ज़रूरी नहीं.`;
    }
    return next;
  });
  const byId = new Map(placed.map((row) => [row.id, row]));
  for (const row of placed) {
    if (!row.mirrorOf) continue;
    const canonical = byId.get(row.mirrorOf);
    if (!canonical) continue;
    const note = `${row.label} इसी backend value को दिखाता है. यह दूसरी setting नहीं है.`;
    if (!String(canonical.details || "").includes("यह दूसरी setting नहीं है.")) {
      canonical.details = `${canonical.details || ""} ${note}`.trim();
    }
    if (row.section === canonical.section) row.visible = false;
  }
  const sectionIndex = new Map(SECTIONS.map((section, index) => [section.id, index]));
  placed.sort((a, b) => {
    const sectionDelta = (sectionIndex.get(a.section) ?? 99) - (sectionIndex.get(b.section) ?? 99);
    if (sectionDelta !== 0) return sectionDelta;
    const groupDelta = groupRank(a.section, a.group) - groupRank(b.section, b.group);
    if (groupDelta !== 0) return groupDelta;
    return a._index - b._index;
  });
  return placed.map((row) => {
    const copy = { ...row };
    delete copy._index;
    return copy;
  });
}

function deadline(promise, ms) {
  return new Promise((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      resolve({ timedOut: true });
    }, ms);
    Promise.resolve(promise).then(
      (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({ timedOut: false, value });
      },
      () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({ timedOut: false, error: true });
      }
    );
  });
}

function redisView() {
  const redis = require("../config/redis");
  return {
    open: Boolean(redis && redis.isOpen),
    ready: Boolean(redis && redis.isReady),
    host: process.env.REDIS_HOST || "127.0.0.1",
    port: Number(process.env.REDIS_PORT || 6379)
  };
}

async function queueView(redisReady) {
  if (!redisReady) {
    return { available: false, reason: "redis_not_ready" };
  }
  try {
    const queues = require("./queue/siteQueue");
    const status = queues.queueConnection && queues.queueConnection.status;
    if (status !== "ready") {
      return { available: false, reason: queues.getQueueConnectionError() || "redis_not_ready" };
    }
    const probe = await deadline(
      Promise.all([
        queues.siteCheckQueue.isPaused(),
        queues.heavyTaskQueue.isPaused(),
        queues.siteCheckQueue.getJobCounts("waiting", "active", "failed"),
        queues.heavyTaskQueue.getJobCounts("waiting", "active", "failed"),
        queues.getQueueCompatibility()
      ]),
      800
    );
    if (probe.timedOut || probe.error || !probe.value) {
      return { available: false, reason: "queue_probe_failed" };
    }
    const [sitePaused, heavyPaused, siteCounts, heavyCounts, compatibility] = probe.value;
    return {
      available: true,
      sitePaused: sitePaused === true,
      heavyPaused: heavyPaused === true,
      waiting: (Number(siteCounts.waiting) || 0) + (Number(heavyCounts.waiting) || 0),
      active: (Number(siteCounts.active) || 0) + (Number(heavyCounts.active) || 0),
      failed: (Number(siteCounts.failed) || 0) + (Number(heavyCounts.failed) || 0),
      version: compatibility && compatibility.version ? String(compatibility.version) : null
    };
  } catch {
    return { available: false, reason: "queue_probe_failed" };
  }
}

async function lockView(redisOpen) {
  if (!redisOpen) return { available: false, reason: "redis_not_connected" };
  try {
    const redis = require("../config/redis");
    const probe = await deadline(
      Promise.all([redis.get(SCHEDULER_LOCK_KEY), redis.ttl(SCHEDULER_LOCK_KEY)]),
      800
    );
    if (probe.timedOut || probe.error || !probe.value) return { available: false, reason: "lock_probe_failed" };
    const [owner, ttl] = probe.value;
    return {
      available: true,
      held: Boolean(owner),
      ttlSeconds: Number.isFinite(Number(ttl)) && Number(ttl) >= 0 ? Number(ttl) : null
    };
  } catch {
    return { available: false, reason: "lock_probe_failed" };
  }
}

function telegramView() {
  const status = getTelegramConfigStatus();
  const token = String(process.env.TELEGRAM_BOT_TOKEN || "").trim();
  const chatId = String(process.env.TELEGRAM_CHAT_ID || "").trim();
  return {
    configured: status.configured === true,
    valid: status.valid === true,
    reason: status.reason || null,
    tokenMask: token ? maskTail(token) : "",
    chatMask: chatId ? maskTail(chatId) : ""
  };
}

function osView() {
  const total = os.totalmem();
  const free = os.freemem();
  return {
    cpuCount: Array.isArray(os.cpus()) ? os.cpus().length : 0,
    load: os.loadavg().map((n) => Math.round(n * 100) / 100),
    memoryUsedPct: total > 0 ? Math.round(((total - free) / total) * 100) : 0,
    memoryFreeMb: Math.round(free / (1024 * 1024)),
    memoryTotalMb: Math.round(total / (1024 * 1024))
  };
}

function poolView() {
  const limit = envInt("DB_POOL_LIMIT", 20);
  const name = String(process.env.DB_NAME || "").trim();
  return {
    host: process.env.DB_HOST || "127.0.0.1",
    port: envInt("DB_PORT", 3306),
    limit: limit > 0 ? limit : 20,
    databaseConfigured: Boolean(name)
  };
}

function flagLocked(plane, flag) {
  return Boolean(flag && (plane.forceDisabledCapabilities || []).includes(flag));
}

function editableControl(id, plane) {
  const spec = CONTROL_FIELDS[id];
  if (!spec) return { access: ACCESS.UNAVAILABLE, reason: "This control is not wired to a backend API." };
  if (spec.flag && flagLocked(plane, spec.flag)) {
    return {
      access: ACCESS.LOCKED,
      reason: `Server environment AUTOMATION_FORCE_DISABLE_${spec.flag} forces this OFF. Deployment access is required.`
    };
  }
  if (id === "security.master" && plane.masterForceDisabled === true) {
    return {
      access: ACCESS.LOCKED,
      reason: "AUTOMATION_FORCE_DISABLE_MASTER forces Master OFF. Deployment access is required."
    };
  }
  if (id === "security.emergencyStop" && plane.emergencyStopEnvOverride === true) {
    return {
      access: ACCESS.LOCKED,
      reason: "AUTOMATION_EMERGENCY_STOP is set in the server environment. Clearing it here would not stick."
    };
  }
  return { access: ACCESS.EDITABLE, reason: "" };
}

function boolField(spec, current, gate) {
  const access = gate.access;
  return field({
    ...spec,
    access,
    accessReason: gate.reason,
    fieldType: "boolean",
    currentValue: current === true,
    displayValue: onOff(current === true),
    allowedText: "ON or OFF",
    options: [
      { value: true, label: "ON" },
      { value: false, label: "OFF" }
    ],
    api: access === ACCESS.EDITABLE ? controlApi() : null
  });
}

function buildFields(ctx) {
  const { plane, flags, gemini, queue, lock, schedulerActive, telegram, resources, sources, geminiLogs } = ctx;
  const force = (id) => editableControl(id, plane);
  const queueCounts = (key, label) =>
    queue.available
      ? field({
          id: `backend.queues.${key}`,
          section: "backend",
          label,
          access: ACCESS.READ_ONLY,
          accessReason: "Job counts come from BullMQ. This page does not edit them.",
          fieldType: "status",
          currentValue: queue[key],
          displayValue: String(queue[key]),
          details: "Queues: site-check-queue and heavy-task-queue."
        })
      : field({
          id: `backend.queues.${key}`,
          section: "backend",
          label,
          access: ACCESS.UNAVAILABLE,
          accessReason: "BullMQ counts need a ready Redis connection. Nothing was changed.",
          fieldType: "status",
          currentValue: null,
          displayValue: "Unavailable",
          details: queue.reason || ""
        });

  const geminiReady = Boolean(gemini);
  const geminiBlock = (id, label, extra) =>
    field({
      id,
      section: "gemini",
      label,
      access: ACCESS.UNAVAILABLE,
      accessReason: "Gemini configuration could not be read. Nothing was changed.",
      fieldType: "status",
      currentValue: null,
      displayValue: "Unavailable",
      ...extra
    });

  const keyMissing = !gemini || gemini.keyConfigured !== true;

  return arrange([
    field({
      id: "backend.redis.status",
      section: "backend",
      label: "Redis status",
      access: ACCESS.READ_ONLY,
      accessReason: "Connection state comes from the running Redis client.",
      fieldType: "status",
      currentValue: ctx.redis.ready ? "ready" : ctx.redis.open ? "connecting" : "not connected",
      displayValue: ctx.redis.ready ? "Ready" : ctx.redis.open ? "Connecting" : "Not connected",
      details: "Password is never shown."
    }),
    queue.available && queue.version
      ? field({
          id: "backend.redis.version",
          section: "backend",
          label: "Redis version",
          access: ACCESS.READ_ONLY,
          accessReason: "Version is reported by Redis INFO. It is not editable.",
          fieldType: "status",
          currentValue: queue.version,
          displayValue: queue.version
        })
      : field({
          id: "backend.redis.version",
          section: "backend",
          label: "Redis version",
          access: ACCESS.UNAVAILABLE,
          accessReason: "Redis INFO is available only while Redis is connected.",
          fieldType: "status",
          currentValue: null,
          displayValue: "Unavailable"
        }),
    field({
      id: "backend.redis.host",
      section: "backend",
      label: "Redis host",
      access: ACCESS.READ_ONLY,
      accessReason: "REDIS_HOST is process environment. Changing it needs a deployment update and restart.",
      fieldType: "status",
      currentValue: ctx.redis.host,
      displayValue: ctx.redis.host,
      details: "Environment: REDIS_HOST"
    }),
    field({
      id: "backend.redis.port",
      section: "backend",
      label: "Redis port",
      access: ACCESS.READ_ONLY,
      accessReason: "REDIS_PORT is process environment. Changing it needs a deployment update and restart.",
      fieldType: "status",
      currentValue: ctx.redis.port,
      displayValue: String(ctx.redis.port),
      allowedText: "1–65535 in the server environment",
      details: "Environment: REDIS_PORT"
    }),
    field({
      id: "backend.redis.test",
      section: "backend",
      label: "Redis connection test",
      description: "Sends PING only. It does not change configuration or start monitoring.",
      access: ACCESS.EDITABLE,
      fieldType: "action",
      currentValue: null,
      displayValue: "Not run",
      allowedText: "Action only. No value is saved.",
      api: { method: "POST", path: "/api/admin/automation-control-center/advanced-settings/actions/redis-test" },
      impact: "यह test configuration नहीं बदलता."
    }),
    queueCounts("waiting", "Queue waiting jobs"),
    queueCounts("active", "Queue active jobs"),
    queueCounts("failed", "Queue failed jobs"),
    queue.available
      ? boolField(
          {
            id: "backend.queues.paused",
            section: "backend",
            label: "Queue pause",
            description: "Pauses or resumes site-check and heavy-task queues through BullMQ.",
            highImpact: true,
            impact: "Queue resume waiting jobs को चलने देगा. यह Monitoring अपने आप ON नहीं करता.",
            details: "Calls pause/resume on the existing BullMQ queues. Does not delete jobs."
          },
          queue.sitePaused === true || queue.heavyPaused === true,
          { access: ACCESS.EDITABLE, reason: "" }
        )
      : field({
          id: "backend.queues.paused",
          section: "backend",
          label: "Queue pause",
          description: "Pauses or resumes site-check and heavy-task queues through BullMQ when Redis is ready.",
          access: ACCESS.UNAVAILABLE,
          accessReason: `${MSG.dependencyRedis} Queue pause is unavailable until Redis is ready.`,
          fieldType: "boolean",
          currentValue: null,
          displayValue: "Unavailable",
          highImpact: true,
          impact: MSG.unsafeStop
        }),
    field({
      id: "backend.worker.status",
      section: "backend",
      label: "Worker status",
      access: ACCESS.READ_ONLY,
      accessReason: "Effective worker permission is derived from Master, Monitoring, Live Crawler, and the worker flag.",
      fieldType: "status",
      currentValue: canRunAutomationWorkers() === true ? "effective" : "not effective",
      displayValue: canRunAutomationWorkers() === true ? "Effective" : "Not effective"
    }),
    boolField(
      {
        id: "backend.worker.activation",
        section: "backend",
        label: "Worker activation",
        description: "Arms WORKER_ACTIVATION_ENABLED. It does not restart the worker process.",
        highImpact: true,
        impact: "Worker activation बदलने से job processing रुक या शुरू हो सकती है.",
        details: "Saved through the existing publishing-controls API."
      },
      flags.WORKER_ACTIVATION_ENABLED === true,
      force("backend.worker.activation")
    ),
    field({
      id: "backend.worker.activity",
      section: "backend",
      label: "Worker activity",
      access: queue.available ? ACCESS.READ_ONLY : ACCESS.UNAVAILABLE,
      accessReason: queue.available
        ? "Activity is the active job count. Individual worker processes are not restarted from here."
        : "Worker activity needs a ready Redis connection.",
      fieldType: "status",
      currentValue: queue.available ? queue.active : null,
      displayValue: queue.available ? `${queue.active} active` : "Unavailable"
    }),
    field({
      id: "backend.worker.restart",
      section: "backend",
      label: "Worker restart",
      access: ACCESS.UNAVAILABLE,
      accessReason: "No admin API restarts the worker process. Use the server process manager.",
      fieldType: "status",
      currentValue: null,
      displayValue: "Unavailable",
      details: "A UI restart button would not be a real control."
    }),
    field({
      id: "backend.scheduler.status",
      section: "backend",
      label: "Scheduler status",
      access: ACCESS.READ_ONLY,
      accessReason: "Shows whether this process currently has the scheduler timer running.",
      fieldType: "status",
      currentValue: schedulerActive ? "running" : "not running",
      displayValue: schedulerActive ? "Running in this process" : "Not running in this process"
    }),
    boolField(
      {
        id: "backend.scheduler.activation",
        section: "backend",
        label: "Scheduler activation",
        highImpact: true,
        impact: "Scheduler ON recurring checks की अनुमति देता है. LIVE checks के लिए Live Crawler भी ON होना चाहिए.",
        details: "Flag SCHEDULER_ACTIVATION_ENABLED via the existing controls API. Does not start a second scheduler."
      },
      flags.SCHEDULER_ACTIVATION_ENABLED === true,
      force("backend.scheduler.activation")
    ),
    field({
      id: "backend.scheduler.interval",
      section: "backend",
      label: "Cycle interval",
      description: "Wake-up interval for the one scheduler timer. Saving does not start a cycle and does not start a second scheduler.",
      access: ACCESS.EDITABLE,
      fieldType: "enum",
      currentValue: schedulerIntervalMinutes(),
      displayValue: `${schedulerIntervalMinutes()} minutes`,
      min: 10,
      max: 30,
      options: SCHEDULER_INTERVAL_OPTIONS.map((minutes) => ({ value: minutes, label: `${minutes} minutes` })),
      allowedText: "10, 15, or 30 minutes",
      highImpact: true,
      impact: "Running timer, जब इस process में हो, नया interval इस्तेमाल करता है. नया cycle तुरंत start नहीं होता. 15 और 30 मिनट checks को कम बार चलाते हैं.",
      api: controlApi(),
      runtimeEffect: "running-timer",
      details: "UPDATE_CHECK_INTERVAL_MINUTES stays clamped to 5–10 minutes until a value is saved here. Saved values are 10, 15, or 30 only. In cluster mode the lock holder applies the saved interval on its next lock refresh, or immediately when this process holds the timer. Per-source poll overrides are unchanged."
    }),
    field({
      id: "backend.scheduler.lastRun",
      section: "backend",
      label: "Scheduler last run",
      access: ACCESS.UNAVAILABLE,
      accessReason: "The scheduler does not expose a last-run timestamp on an admin API.",
      fieldType: "status",
      currentValue: null,
      displayValue: "Unavailable"
    }),
    field({
      id: "backend.scheduler.nextRun",
      section: "backend",
      label: "Scheduler next run",
      access: ACCESS.UNAVAILABLE,
      accessReason: "The scheduler does not expose a next-run timestamp on an admin API.",
      fieldType: "status",
      currentValue: null,
      displayValue: "Unavailable"
    }),
    lock.available
      ? field({
          id: "backend.scheduler.lock",
          section: "backend",
          label: "Scheduler lock",
          access: ACCESS.READ_ONLY,
          accessReason: "Lock holder is stored in Redis. The owner id is not shown. This page cannot take or release the lock.",
          fieldType: "status",
          currentValue: lock.held ? "held" : "free",
          displayValue: lock.held ? `Held${lock.ttlSeconds != null ? ` · TTL ${lock.ttlSeconds}s` : ""}` : "Not held"
        })
      : field({
          id: "backend.scheduler.lock",
          section: "backend",
          label: "Scheduler lock",
          access: ACCESS.UNAVAILABLE,
          accessReason: "Scheduler lock cannot be read until Redis is connected.",
          fieldType: "status",
          currentValue: null,
          displayValue: "Unavailable"
        }),

    boolField(
      {
        id: "monitoring.enabled",
        section: "monitoring",
        label: "Monitoring",
        description: "Authorizes production monitoring. It does not publish pages.",
        highImpact: true,
        impact: "Monitoring ON approved official URLs की GET checks authorize करता है. Publish नहीं होता.",
        details: "Flag PRODUCTION_MONITORING_ENABLED. GET-only and approved-source rules stay in force."
      },
      flags.PRODUCTION_MONITORING_ENABLED === true,
      force("monitoring.enabled")
    ),
    boolField(
      {
        id: "monitoring.liveCrawler",
        section: "monitoring",
        label: "Live Crawler",
        highImpact: true,
        impact: "Live Crawler ON होने पर भी unapproved hosts और non-GET requests block रहते हैं.",
        details: "Flag LIVE_CRAWLER_ENABLED. Requires Monitoring and Scheduler."
      },
      flags.LIVE_CRAWLER_ENABLED === true,
      force("monitoring.liveCrawler")
    ),
    field({
      id: "monitoring.approvedSources",
      section: "monitoring",
      label: "Approved sources",
      access: sources.ok ? ACCESS.READ_ONLY : ACCESS.READ_ONLY,
      accessReason: "Sources are edited on the Monitoring page. Advanced Settings does not add hosts.",
      fieldType: "status",
      currentValue: sources.ok ? sources.enabled : null,
      displayValue: sources.ok ? `${sources.enabled} enabled · ${sources.total} listed` : "Open Monitoring",
      href: "/admin/monitoring",
      details: "Unapproved hosts stay blocked by the monitoring URL policy."
    }),
    field({
      id: "monitoring.requestTimeout",
      section: "monitoring",
      label: "Request timeout",
      description: "Default GET timeout for the next monitoring fetch. A per-source time limit still wins for that source and cannot exceed 25 seconds.",
      access: ACCESS.EDITABLE,
      fieldType: "integer",
      currentValue: resolveMonitoringTimeoutMs(),
      displayValue: `${resolveMonitoringTimeoutMs()} ms`,
      min: OPERATIONAL_BOUNDS.monitoringTimeoutMs.min,
      max: OPERATIONAL_BOUNDS.monitoringTimeoutMs.max,
      step: 1,
      suffix: "ms",
      allowedText: "Whole number from 5000 to 25000 milliseconds",
      highImpact: true,
      impact: "अगली monitoring GET इस timeout का इस्तेमाल करेगी, जब उस source का अपना time limit न हो. यह save कोई check नहीं चलाती.",
      api: controlApi(),
      runtimeEffect: "next-monitoring-get",
      details: "Read by the monitoring HTTP safety layer and the site checker. The checker still refuses to wait longer than 25000 ms."
    }),
    field({
      id: "monitoring.maxResponse",
      section: "monitoring",
      label: "Maximum response size",
      description: "Byte cap for the next monitoring response. A per-source size rule can only make that source smaller.",
      access: ACCESS.EDITABLE,
      fieldType: "integer",
      currentValue: maxResponseBytes(),
      displayValue: `${maxResponseBytes()} bytes`,
      min: OPERATIONAL_BOUNDS.maxResponseBytes.min,
      max: OPERATIONAL_BOUNDS.maxResponseBytes.max,
      step: 1,
      suffix: "bytes",
      allowedText: "Whole number from 65536 to 8388608 bytes",
      highImpact: true,
      impact: "अगली monitoring response इसी byte limit पर रुकेगी. 8 MB से ऊपर save नहीं होता. यह save कोई download नहीं करती.",
      api: controlApi(),
      runtimeEffect: "next-monitoring-get",
      details: "UPDATE_MAX_HTML_BYTES is used only when no value has been saved here. The 8 MB hard ceiling stays in force."
    }),
    field({
      id: "monitoring.retryAttempts",
      section: "monitoring",
      label: "Retry attempts",
      access: ACCESS.READ_ONLY,
      accessReason: "The checker does not retry a fetch on its own. New site-check jobs use Queue retry attempts in System Limits. This row shows that same number and is not a second control.",
      fieldType: "status",
      currentValue: resolveQueueJobOptions().attempts,
      displayValue: String(resolveQueueJobOptions().attempts),
      allowedText: "Edit Queue retry attempts. Allowed: 1–5",
      runtimeEffect: "next-site-check-job",
      details: "Jobs already in the queue keep the attempts they were created with."
    }),
    field({
      id: "monitoring.checkInterval",
      section: "monitoring",
      label: "Check interval",
      access: ACCESS.READ_ONLY,
      accessReason: "This is the Cycle interval from Backend Services. Change it there. This row is not a second timer.",
      fieldType: "status",
      currentValue: schedulerIntervalMinutes(),
      displayValue: `${schedulerIntervalMinutes()} minutes`,
      allowedText: "10, 15, or 30 minutes via Cycle interval",
      runtimeEffect: "running-timer"
    }),
    field({
      id: "monitoring.failedRetry",
      section: "monitoring",
      label: "Failed source retry",
      access: ACCESS.UNAVAILABLE,
      accessReason: "Retrying a source from here would contact the official site. Use Monitoring only when you intend to run a check.",
      fieldType: "status",
      currentValue: null,
      displayValue: "Unavailable",
      href: "/admin/monitoring"
    }),
    field({
      id: "monitoring.logs",
      section: "monitoring",
      label: "Monitoring logs",
      access: ACCESS.READ_ONLY,
      accessReason: "Logs stay in the existing audit log. This page does not delete them.",
      fieldType: "status",
      currentValue: null,
      displayValue: "Open Logs",
      href: "/admin/automation-control-center/logs"
    }),

    ...(geminiReady
      ? [
          boolField(
            {
              id: "gemini.apiEnabled",
              section: "gemini",
              label: "Gemini API",
              description: "Turns the saved Gemini API switch on or off. It does not publish.",
              highImpact: true,
              impact: "API ON होने पर भी Admin YES जरूरी रहता है. Auto-Publish locked रहता है.",
              details: "POST /api/admin/gemini/config via the existing Gemini service."
            },
            gemini.apiEnabled === true,
            { access: ACCESS.EDITABLE, reason: "" }
          ),
          field({
            id: "gemini.apiKey",
            section: "gemini",
            label: "Gemini API key",
            description: "Replaces the saved key. The current key is never shown.",
            access: ACCESS.EDITABLE,
            accessReason: keyMissing ? "No key is saved yet." : "",
            fieldType: "secret",
            currentValue: keyMissing ? null : gemini.keyLast4,
            displayValue: keyMissing ? "Not configured" : maskTail(gemini.keyLast4),
            allowedText: "8–256 characters, no leading or trailing spaces. Empty value is rejected.",
            highImpact: true,
            impact: "Key replace के बाद connection status reset होता है. पुरानी key फिर नहीं दिखेगी.",
            api: controlApi(),
            details: "Stored by the existing Gemini key file. Responses contain only the last four characters."
          }),
          field({
            id: "gemini.model",
            section: "gemini",
            label: "Gemini model",
            access: ACCESS.EDITABLE,
            fieldType: "enum",
            currentValue: gemini.model,
            displayValue: gemini.model,
            options: (gemini.models || geminiApi.MODELS).map((model) => ({ value: model, label: model })),
            allowedText: (gemini.models || geminiApi.MODELS).join(", "),
            highImpact: false,
            impact: "Model बदलने से अगली Gemini request उसी model पर जाएगी. Publish नहीं होता.",
            api: controlApi()
          }),
          field({
            id: "gemini.connectionTest",
            section: "gemini",
            label: "Gemini connection test",
            description: "Uses the existing Gemini test API. It sends one real request only after you confirm. It does not send Telegram or publish.",
            access: ACCESS.EDITABLE,
            fieldType: "action",
            currentValue: gemini.connectionStatus || "unknown",
            displayValue: gemini.connectionMessage || gemini.connectionStatus || "Not run",
            allowedText: "Action only. Not run automatically.",
            api: { method: "POST", path: "/api/admin/gemini/test" },
            impact: "यह एक real Gemini request भेजता है."
          }),
          boolField(
            {
              id: "gemini.pdfEnabled",
              section: "gemini",
              label: "PDF processing",
              impact: "PDF processing बंद होने पर PDF extract नहीं होगा.",
              api: controlApi()
            },
            gemini.processing && gemini.processing.pdfEnabled === true,
            { access: ACCESS.EDITABLE, reason: "" }
          ),
          boolField(
            {
              id: "gemini.imageEnabled",
              section: "gemini",
              label: "Image processing",
              impact: "Image processing बंद होने पर image extract नहीं होगा.",
              api: controlApi()
            },
            gemini.processing && gemini.processing.imageEnabled === true,
            { access: ACCESS.EDITABLE, reason: "" }
          ),
          field({
            id: "gemini.maxFileMb",
            section: "gemini",
            label: "Maximum file size",
            access: ACCESS.EDITABLE,
            fieldType: "integer",
            currentValue: gemini.processing ? gemini.processing.maxFileMb : null,
            displayValue: gemini.processing ? `${gemini.processing.maxFileMb} MB` : "—",
            min: 1,
            max: 12,
            step: 1,
            allowedText: "Whole number from 1 to 12 MB",
            impact: "File size limit से बड़ी file reject होगी. Value silently change नहीं होती.",
            api: controlApi(),
            suffix: "MB",
            runtimeEffect: "next-gemini-request",
            details: "The next Gemini file check reads this saved limit. Saving does not send a file."
          }),
          field({
            id: "gemini.timeoutMs",
            section: "gemini",
            label: "Request timeout",
            access: ACCESS.EDITABLE,
            fieldType: "integer",
            currentValue: gemini.extraction ? gemini.extraction.timeoutMs : null,
            displayValue: gemini.extraction ? `${gemini.extraction.timeoutMs} ms` : "—",
            min: 5000,
            max: 180000,
            step: 1,
            allowedText: "Whole number from 5000 to 180000 milliseconds",
            suffix: "ms",
            api: controlApi(),
            runtimeEffect: "next-gemini-request",
            details: "The next Gemini request uses this timeout. Saving does not call Gemini."
          }),
          field({
            id: "gemini.temperature",
            section: "gemini",
            label: "Temperature",
            access: ACCESS.EDITABLE,
            fieldType: "number",
            currentValue: gemini.extraction ? gemini.extraction.temperature : null,
            displayValue: gemini.extraction ? String(gemini.extraction.temperature) : "—",
            min: 0,
            max: 1,
            step: 0.1,
            allowedText: "0 to 1, one decimal place (0, 0.1, … 1). Other values are rejected.",
            api: controlApi(),
            runtimeEffect: "next-gemini-request",
            details: "The next Gemini request uses this temperature. Saving does not call Gemini."
          }),
          field({
            id: "gemini.usage",
            section: "gemini",
            label: "Usage and errors",
            access: ACCESS.READ_ONLY,
            accessReason: "Usage history is the existing Gemini log. Secrets are not stored in it.",
            fieldType: "status",
            currentValue: geminiLogs.length,
            displayValue: `${geminiLogs.length} recent log rows`,
            details: "Newest rows are included in diagnostics.geminiLogs."
          })
        ]
      : [
          geminiBlock("gemini.apiEnabled", "Gemini API"),
          geminiBlock("gemini.apiKey", "Gemini API key"),
          geminiBlock("gemini.model", "Gemini model"),
          geminiBlock("gemini.connectionTest", "Gemini connection test"),
          geminiBlock("gemini.pdfEnabled", "PDF processing"),
          geminiBlock("gemini.imageEnabled", "Image processing"),
          geminiBlock("gemini.maxFileMb", "Maximum file size"),
          geminiBlock("gemini.timeoutMs", "Request timeout"),
          geminiBlock("gemini.temperature", "Temperature"),
          geminiBlock("gemini.usage", "Usage and errors")
        ]),

    boolField(
      {
        id: "recruitment.pipeline",
        section: "recruitment",
        label: "Recruitment Pipeline",
        highImpact: true,
        impact: "Pipeline ON matching की अनुमति देता है. Admin YES और Auto-Publish lock नहीं हटते.",
        details: "Flag RECRUITMENT_PIPELINE_ENABLED."
      },
      flags.RECRUITMENT_PIPELINE_ENABLED === true,
      force("recruitment.pipeline")
    ),
    boolField(
      {
        id: "recruitment.aiDraft",
        section: "recruitment",
        label: "AI Draft Processing",
        highImpact: true,
        impact: "AI draft ON होने पर भी Admin YES के बिना publish नहीं होता.",
        details: "Flag AUTO_DRAFT_ENABLED. This is also the draft-creation switch."
      },
      flags.AUTO_DRAFT_ENABLED === true,
      force("recruitment.aiDraft")
    ),
    field({
      id: "recruitment.duplicateDetection",
      section: "recruitment",
      label: "Duplicate detection",
      access: ACCESS.LOCKED,
      accessReason: "Duplicate checks stay on inside review and Gemini draft flow. There is no switch to turn them off.",
      fieldType: "status",
      currentValue: true,
      displayValue: "ON",
      details: "Locked so Advanced Settings cannot weaken duplicate detection."
    }),
    field({
      id: "recruitment.matching",
      section: "recruitment",
      label: "Recruitment matching",
      access: ACCESS.READ_ONLY,
      accessReason: "Matching runs only when the Recruitment Pipeline is effectively authorized. The switch is Recruitment Pipeline above.",
      fieldType: "status",
      currentValue: canRunProductionPipeline() === true,
      displayValue: canRunProductionPipeline() === true ? "Effective" : "Not effective"
    }),
    field({
      id: "recruitment.draftCreation",
      section: "recruitment",
      label: "Draft creation",
      access: ACCESS.READ_ONLY,
      accessReason: "Effective draft creation uses AI Draft Processing plus pipeline gates. Admin YES remains mandatory.",
      fieldType: "status",
      currentValue: canAutoDraft() === true,
      displayValue: canAutoDraft() === true ? "Effective" : "Not effective"
    }),
    field({
      id: "recruitment.retryFailed",
      section: "recruitment",
      label: "Retry failed processing",
      access: ACCESS.UNAVAILABLE,
      accessReason: "There is no admin API that retries failed recruitment processing without running the worker again.",
      fieldType: "status",
      currentValue: null,
      displayValue: "Unavailable"
    }),
    field({
      id: "recruitment.history",
      section: "recruitment",
      label: "Processing history",
      access: ACCESS.READ_ONLY,
      accessReason: "History stays in audit logs and Gemini usage. This page does not rewrite it.",
      fieldType: "status",
      currentValue: null,
      displayValue: "Open Logs",
      href: "/admin/automation-control-center/logs"
    }),

    boolField(
      {
        id: "notification.gateway",
        section: "notification",
        label: "Notification Gateway",
        highImpact: true,
        impact: "Gateway ON Telegram को अपने flag के बिना message नहीं भेजता."
      },
      flags.NOTIFICATION_GATEWAY_ENABLED === true,
      force("notification.gateway")
    ),
    boolField(
      {
        id: "notification.telegram",
        section: "notification",
        label: "Telegram channel",
        highImpact: true,
        impact: "Telegram ON होने पर भी Dry Run और Emergency Stop message नहीं भेजते.",
        details: "Does not send a test message."
      },
      flags.TELEGRAM_DELIVERY_ENABLED === true,
      force("notification.telegram")
    ),
    field({
      id: "notification.botToken",
      section: "notification",
      label: "Telegram bot token",
      access: telegram.tokenMask ? ACCESS.READ_ONLY : ACCESS.NOT_CONFIGURED,
      accessReason: telegram.tokenMask
        ? "TELEGRAM_BOT_TOKEN is server environment. This page cannot replace credentials."
        : "TELEGRAM_BOT_TOKEN is missing. Set it in the server environment. It is not entered here.",
      fieldType: "secret",
      currentValue: telegram.tokenMask || null,
      displayValue: telegram.tokenMask || "Not configured",
      details: "The full token is never returned."
    }),
    field({
      id: "notification.chatId",
      section: "notification",
      label: "Telegram chat ID",
      access: telegram.chatMask ? ACCESS.READ_ONLY : ACCESS.NOT_CONFIGURED,
      accessReason: telegram.chatMask
        ? "TELEGRAM_CHAT_ID is server environment. Deployment access is required."
        : "TELEGRAM_CHAT_ID is missing. Set it in the server environment.",
      fieldType: "status",
      currentValue: telegram.chatMask || null,
      displayValue: telegram.chatMask || "Not configured",
      details: "Only the last four characters are shown."
    }),
    field({
      id: "notification.testMessage",
      section: "notification",
      label: "Test message",
      access: ACCESS.UNAVAILABLE,
      accessReason: "A test message would send a real Telegram message. Advanced Settings does not send one.",
      fieldType: "status",
      currentValue: null,
      displayValue: "Unavailable"
    }),
    field({
      id: "notification.deliveryRetry",
      section: "notification",
      label: "Delivery retry",
      description: "How many times the notification gateway tries one Telegram delivery. Saving does not send a message.",
      access: ACCESS.EDITABLE,
      fieldType: "integer",
      currentValue: resolveNotificationRetryAttempts(),
      displayValue: String(resolveNotificationRetryAttempts()),
      min: OPERATIONAL_BOUNDS.notificationRetryAttempts.min,
      max: OPERATIONAL_BOUNDS.notificationRetryAttempts.max,
      step: 1,
      allowedText: "Whole number from 1 to 3",
      highImpact: true,
      impact: "अगली real delivery पर यही retry count लगेगा. यह save कोई Telegram message नहीं भेजती. 3 से ज्यादा की value save नहीं होती.",
      api: controlApi(),
      runtimeEffect: "next-notification-delivery",
      details: "Read when a delivery starts. The delay between tries stays 500 ms times the attempt number."
    }),
    field({
      id: "notification.failedQueue",
      section: "notification",
      label: "Failed notification queue",
      access: ACCESS.UNAVAILABLE,
      accessReason: "The notification gateway does not expose a failed-message queue.",
      fieldType: "status",
      currentValue: null,
      displayValue: "Unavailable"
    }),
    field({
      id: "notification.logs",
      section: "notification",
      label: "Delivery logs",
      access: ACCESS.READ_ONLY,
      accessReason: "Delivery records stay in the audit log.",
      fieldType: "status",
      currentValue: null,
      displayValue: "Open Logs",
      href: "/admin/automation-control-center/logs"
    }),

    field({
      id: "limits.concurrency",
      section: "limits",
      label: "Maximum concurrent jobs",
      access: ACCESS.READ_ONLY,
      accessReason: "UPDATE_WORKER_CONCURRENCY is read when the worker process is created. BullMQ does not change concurrency of the running worker. A saved value here would not take effect.",
      fieldType: "status",
      currentValue: envInt("UPDATE_WORKER_CONCURRENCY", 5),
      displayValue: String(envInt("UPDATE_WORKER_CONCURRENCY", 5)),
      allowedText: "Positive integer via UPDATE_WORKER_CONCURRENCY, then restart the worker",
      runtimeEffect: "process-start",
      details: "Heavy tasks use HEAVY_TASK_WORKER_CONCURRENCY (default 2), also fixed at worker start."
    }),
    field({
      id: "limits.queueAttempts",
      section: "limits",
      label: "Queue retry attempts",
      description: "BullMQ attempts copied onto each new site-check job. Saving does not add a job.",
      access: ACCESS.EDITABLE,
      fieldType: "integer",
      currentValue: resolveQueueJobOptions().attempts,
      displayValue: String(resolveQueueJobOptions().attempts),
      min: OPERATIONAL_BOUNDS.queueAttempts.min,
      max: OPERATIONAL_BOUNDS.queueAttempts.max,
      step: 1,
      allowedText: "Whole number from 1 to 5",
      highImpact: true,
      impact: "अगली नई site-check job पर यही attempts लिखा जाएगा. जो job पहले से queue में है, उसका attempts नहीं बदलता. यह save job add नहीं करती.",
      api: controlApi(),
      runtimeEffect: "next-site-check-job",
      details: "Read in enqueueSiteCheckJob. Existing waiting jobs keep their original attempts."
    }),
    field({
      id: "limits.queueBackoff",
      section: "limits",
      label: "Queue retry backoff",
      description: "Exponential backoff delay, in milliseconds, copied onto each new site-check job. Saving does not add a job.",
      access: ACCESS.EDITABLE,
      fieldType: "integer",
      currentValue: resolveQueueJobOptions().backoffMs,
      displayValue: `${resolveQueueJobOptions().backoffMs} ms`,
      min: OPERATIONAL_BOUNDS.queueBackoffMs.min,
      max: OPERATIONAL_BOUNDS.queueBackoffMs.max,
      step: 1,
      suffix: "ms",
      allowedText: "Whole number from 1000 to 30000 milliseconds",
      highImpact: true,
      impact: "अगली नई site-check job का exponential backoff delay यही होगा. मौजूदा jobs नहीं बदलतीं. यह save job add नहीं करती.",
      api: controlApi(),
      runtimeEffect: "next-site-check-job",
      details: "Backoff type stays exponential. Only the delay is configurable."
    }),
    field({
      id: "limits.jobTimeout",
      section: "limits",
      label: "Job timeout",
      access: ACCESS.READ_ONLY,
      accessReason: "Site-check jobs do not set a timeout, and the worker lock duration is fixed when the worker process starts. There is no runtime control to change either one.",
      fieldType: "status",
      currentValue: null,
      displayValue: "BullMQ default",
      runtimeEffect: "process-start"
    }),
    field({
      id: "limits.apiRate",
      section: "limits",
      label: "API rate limits",
      access: ACCESS.READ_ONLY,
      accessReason: "RATE_LIMIT_* values are copied into the rate-limit middleware when this process starts. Saving a number here would not change the running limiter.",
      fieldType: "status",
      runtimeEffect: "process-start",
      currentValue: {
        windowMs: envInt("RATE_LIMIT_WINDOW_MS", 15 * 60 * 1000),
        apiMax: envInt("RATE_LIMIT_API_MAX", 1200),
        strictMax: envInt("RATE_LIMIT_API_STRICT_MAX", 15)
      },
      displayValue: `API max ${envInt("RATE_LIMIT_API_MAX", 1200)} · strict ${envInt("RATE_LIMIT_API_STRICT_MAX", 15)}`,
      details: "Notification gateway per-minute cap uses NOTIFICATION_GATEWAY_RATE_LIMIT_PER_MIN (default 60)."
    }),
    field({
      id: "limits.monitoringResponse",
      section: "limits",
      label: "Monitoring response limit",
      access: ACCESS.READ_ONLY,
      accessReason: "Same effective cap as Monitoring maximum response size. Edit that field. This row is not a second limit.",
      fieldType: "status",
      currentValue: maxResponseBytes(),
      displayValue: `${maxResponseBytes()} bytes`,
      runtimeEffect: "next-monitoring-get"
    }),
    field({
      id: "limits.logRetention",
      section: "limits",
      label: "Log retention",
      access: ACCESS.READ_ONLY,
      accessReason: "UPDATE_RETENTION_DAYS is read when the scheduler module loads. The scheduler only reports rows older than that window. It never deletes logs, so a control here would not change retention.",
      fieldType: "status",
      currentValue: envInt("UPDATE_RETENTION_DAYS", 30),
      displayValue: `${envInt("UPDATE_RETENTION_DAYS", 30)} days`,
      runtimeEffect: "process-start",
      details: "A process restart is required before a new environment value is read. This page does not delete logs."
    }),
    field({
      id: "limits.cpuMemory",
      section: "limits",
      label: "CPU and memory",
      access: ACCESS.READ_ONLY,
      accessReason: "Live process stats. Not a configuration value.",
      fieldType: "status",
      currentValue: {
        cpuCount: resources.cpuCount,
        load: resources.load,
        memoryUsedPct: resources.memoryUsedPct
      },
      displayValue: `${resources.cpuCount} CPUs · memory ${resources.memoryUsedPct}% used · ${resources.memoryFreeMb}/${resources.memoryTotalMb} MB free`
    }),
    field({
      id: "limits.dbPool",
      section: "limits",
      label: "Database connection pool",
      access: resources.pool.databaseConfigured ? ACCESS.READ_ONLY : ACCESS.NOT_CONFIGURED,
      accessReason: resources.pool.databaseConfigured
        ? "DB_POOL_LIMIT, host, and port come from the server environment. Credentials are not shown."
        : "DB_NAME is missing. Set the database in the server environment.",
      fieldType: "status",
      currentValue: {
        host: resources.pool.host,
        port: resources.pool.port,
        connectionLimit: resources.pool.limit,
        databaseConfigured: resources.pool.databaseConfigured
      },
      displayValue: resources.pool.databaseConfigured
        ? `${resources.pool.host}:${resources.pool.port} · pool ${resources.pool.limit}`
        : "Database name not configured",
      details: "User and password are never returned."
    }),

    boolField(
      {
        id: "security.master",
        section: "security",
        label: "Master Automation",
        description: "Execution permission. Capabilities still need their own switches. This page does not promote LIVE mode.",
        highImpact: true,
        impact: "Master ON execution की अनुमति देता है. Auto-Publish locked रहता है. LIVE mode यहाँ से ON नहीं होता.",
        details: "promoteToLive is not sent."
      },
      plane.masterEnabled === true,
      force("security.master")
    ),
    boolField(
      {
        id: "security.emergencyStop",
        section: "security",
        label: "Emergency Stop",
        highImpact: true,
        impact: "Emergency Stop हटाने के बाद Master अपने आप ON नहीं होता.",
        details: "Uses the existing emergency-stop control. Engaging it also forces DORMANT."
      },
      plane.emergencyStop === true,
      force("security.emergencyStop")
    ),
    boolField(
      {
        id: "security.dryRun",
        section: "security",
        label: "Dry Run",
        highImpact: true,
        impact: "Dry Run approved GET और detect तक सीमित है. Telegram और publish नहीं चलते.",
        details: "Sets mode DRY_RUN or returns to DORMANT. It does not set LIVE."
      },
      plane.dryRun === true,
      force("security.dryRun")
    ),
    field({
      id: "security.manualApproval",
      section: "security",
      label: "Manual approval required",
      access: ACCESS.LOCKED,
      accessReason: "Admin YES/NO stays mandatory. Gemini and publish paths cannot skip it from this page.",
      fieldType: "status",
      currentValue: true,
      displayValue: "YES",
      details: "Locked."
    }),
    field({
      id: "security.domainRestriction",
      section: "security",
      label: "Approved domain restriction",
      access: ACCESS.LOCKED,
      accessReason: "Monitoring accepts approved official URLs only. This restriction cannot be turned off.",
      fieldType: "status",
      currentValue: true,
      displayValue: "ON"
    }),
    field({
      id: "security.getOnly",
      section: "security",
      label: "Monitoring method",
      access: ACCESS.LOCKED,
      accessReason: "Monitoring stays GET-only. Login, forms, and CAPTCHA bypass are not available.",
      fieldType: "status",
      currentValue: "GET",
      displayValue: "GET only"
    }),
    field({
      id: "security.autoPublish",
      section: "security",
      label: "Auto-Publish",
      access: ACCESS.LOCKED,
      accessReason: "Auto-Publish is permanently locked OFF. Human publish stays required.",
      fieldType: "status",
      currentValue: false,
      displayValue: "LOCKED OFF",
      details: `Blocked: ${isAutoPublishBlocked() === true ? "yes" : "no"}`
    }),
    field({
      id: "security.auditLogs",
      section: "security",
      label: "Audit logs",
      access: ACCESS.READ_ONLY,
      accessReason: "Audit entries are appended by the existing audit store. This page does not edit them.",
      fieldType: "status",
      currentValue: null,
      displayValue: "Open Logs",
      href: "/admin/automation-control-center/logs"
    }),
    field({
      id: "security.changeHistory",
      section: "security",
      label: "Configuration change history",
      access: ACCESS.READ_ONLY,
      accessReason: "Saves from this page are recorded as CONFIG_CHANGED with admin, time, and result. Secret values are not stored.",
      fieldType: "status",
      currentValue: null,
      displayValue: "Recorded in audit logs",
      href: "/admin/automation-control-center/logs"
    }),

    field({
      id: "logs.system",
      section: "logs",
      label: "System logs",
      access: ACCESS.READ_ONLY,
      accessReason: "Open the existing Logs page. Advanced Settings does not tail process logs.",
      fieldType: "status",
      currentValue: null,
      displayValue: "Open Logs",
      href: "/admin/automation-control-center/logs"
    }),
    field({
      id: "logs.monitoring",
      section: "logs",
      label: "Monitoring logs",
      access: ACCESS.READ_ONLY,
      accessReason: "Monitoring execution and blocks are in the audit log.",
      fieldType: "status",
      currentValue: null,
      displayValue: "Open Logs",
      href: "/admin/automation-control-center/logs"
    }),
    field({
      id: "logs.worker",
      section: "logs",
      label: "Worker logs",
      access: ACCESS.READ_ONLY,
      accessReason: "Worker failures are audited as WORKER_FAILURE when the worker records them.",
      fieldType: "status",
      currentValue: null,
      displayValue: "Open Logs",
      href: "/admin/automation-control-center/logs"
    }),
    field({
      id: "logs.scheduler",
      section: "logs",
      label: "Scheduler logs",
      access: ACCESS.READ_ONLY,
      accessReason: "Scheduler failures are audited as SCHEDULER_FAILURE when recorded.",
      fieldType: "status",
      currentValue: null,
      displayValue: "Open Logs",
      href: "/admin/automation-control-center/logs"
    }),
    field({
      id: "logs.gemini",
      section: "logs",
      label: "Gemini logs",
      access: geminiReady ? ACCESS.READ_ONLY : ACCESS.UNAVAILABLE,
      accessReason: geminiReady ? "Recent Gemini usage from the existing log." : "Gemini log could not be read.",
      fieldType: "status",
      currentValue: geminiLogs.length,
      displayValue: geminiReady ? `${geminiLogs.length} rows in diagnostics` : "Unavailable"
    }),
    field({
      id: "logs.telegram",
      section: "logs",
      label: "Telegram logs",
      access: ACCESS.READ_ONLY,
      accessReason: "Telegram delivery records stay in the audit log. This page does not send a message to create one.",
      fieldType: "status",
      currentValue: null,
      displayValue: "Open Logs",
      href: "/admin/automation-control-center/logs"
    }),
    field({
      id: "logs.failedJobs",
      section: "logs",
      label: "Failed jobs",
      access: queue.available ? ACCESS.READ_ONLY : ACCESS.UNAVAILABLE,
      accessReason: queue.available
        ? "Failed count from BullMQ. Job payloads are not dumped here."
        : "Failed jobs need a ready Redis connection.",
      fieldType: "status",
      currentValue: queue.available ? queue.failed : null,
      displayValue: queue.available ? String(queue.failed) : "Unavailable"
    }),
    field({
      id: "logs.errors",
      section: "logs",
      label: "Error details",
      access: ACCESS.READ_ONLY,
      accessReason: "Open Logs for audit error rows. Raw secrets are not included.",
      fieldType: "status",
      currentValue: null,
      displayValue: "Open Logs",
      href: "/admin/automation-control-center/logs"
    }),
    field({
      id: "logs.diagnostic",
      section: "logs",
      label: "Diagnostic report",
      description: "Built in the browser from this catalog. It does not call external services again and does not change settings.",
      access: ACCESS.EDITABLE,
      fieldType: "action",
      currentValue: null,
      displayValue: "Not built",
      allowedText: "Local report only.",
      api: null,
      impact: "Report में masked values ही आते हैं."
    })
  ]);
}

async function loadContext() {
  const plane = getControlPlaneSnapshot();
  const flags = getAutomationFlags();
  let gemini = null;
  try {
    gemini = geminiApi.publicConfig();
  } catch {
    gemini = null;
  }
  let geminiLogs = [];
  try {
    geminiLogs = gemini ? geminiApi.listLogs().slice(0, 20) : [];
  } catch {
    geminiLogs = [];
  }
  const redis = redisView();
  const [queue, lock] = await Promise.all([queueView(redis.ready), lockView(redis.open)]);
  const sources = { ok: false, total: 0, enabled: 0 };
  let schedulerActive = false;
  try {
    schedulerActive = isUpdateSchedulerActive() === true;
  } catch {
    schedulerActive = false;
  }
  return {
    plane,
    flags,
    gemini,
    geminiLogs,
    redis,
    queue,
    lock,
    schedulerActive,
    telegram: telegramView(),
    resources: { ...osView(), pool: poolView() },
    sources
  };
}

function safetyFrom(plane) {
  return {
    automationMaster: plane.masterEnabled === true,
    mode: plane.mode,
    emergencyStop: plane.emergencyStop === true,
    executionPermitted: plane.executionPermitted === true,
    autoPublishLocked: true,
    manualApprovalRequired: true,
    livePromotionFromThisPage: false
  };
}

async function getCatalog() {
  const ctx = await loadContext();
  const fields = buildFields(ctx);
  return {
    generatedAt: new Date().toISOString(),
    sections: SECTIONS,
    fields,
    safety: safetyFrom(ctx.plane),
    diagnostics: {
      geminiLogs: ctx.geminiLogs.map((row) => ({
        at: row.at || null,
        outcome: row.outcome || null,
        network: row.network === true,
        model: row.model || null,
        message: row.message || ""
      })),
      queue: ctx.queue.available
        ? { waiting: ctx.queue.waiting, active: ctx.queue.active, failed: ctx.queue.failed, paused: ctx.queue.sitePaused === true }
        : null
    }
  };
}

function indexFields(catalog) {
  const map = new Map();
  for (const row of catalog.fields) map.set(row.id, row);
  return map;
}

function dependencyHolds(need, proposed) {
  if (need === "execution") return proposed.execution === true;
  if (need === "telegram-config") return proposed.telegramValid === true;
  if (need === "master-clear" || need === "dry-run-clear") return proposed.emergency !== true;
  if (need === "monitoring-self") return true;
  return proposed.flags[need] === true;
}

function proposedState(catalog, changes) {
  const byId = indexFields(catalog);
  const plane = getControlPlaneSnapshot();
  const flags = { ...getAutomationFlags() };
  for (const change of changes) {
    const spec = CONTROL_FIELDS[change.id];
    if (spec && spec.flag && typeof change.value === "boolean") flags[spec.flag] = change.value;
  }
  const emergencyChange = changes.find((row) => row.id === "security.emergencyStop");
  const masterChange = changes.find((row) => row.id === "security.master");
  const emergency = emergencyChange ? emergencyChange.value === true : plane.emergencyStop === true;
  const masterRequested = masterChange ? masterChange.value === true : plane.masterEnabled === true;
  const master = emergency ? false : masterRequested;
  return {
    byId,
    flags,
    emergency,
    master,
    execution: master === true && emergency !== true && plane.masterForceDisabled !== true,
    telegramValid: getTelegramConfigStatus().valid === true,
    dryRun: (changes.find((row) => row.id === "security.dryRun") || {}).value
  };
}

function isTenth(value) {
  return Math.abs(value * 10 - Math.round(value * 10)) < 1e-8;
}

function displayFor(row, value) {
  if (row.fieldType === "boolean") return onOff(value === true);
  if (row.fieldType === "secret") return value ? maskTail(value) : "Not configured";
  if (value == null) return "—";
  const match = (row.options || []).find((option) => option.value === value);
  if (match) return match.label;
  if (row.suffix) return `${value} ${row.suffix}`;
  return String(value);
}

function validateChange(row, value, proposed) {
  if (!row) return "Unknown setting. Nothing was saved.";
  if (row.id === "security.autoPublish" || row.id === "recruitment.duplicateDetection") {
    return `${row.label}: ${row.accessReason || "यह field locked है."}`;
  }
  if (row.fieldType === "action") return `${row.label}: यह action Save से configuration नहीं बदलती.`;
  if (row.access === ACCESS.LOCKED) return `${row.label}: ${row.accessReason || "यह field locked है."}`;
  if (row.access === ACCESS.READ_ONLY) return `${row.label}: ${row.accessReason || "यह value server/deployment configuration से आती है."}`;
  if (row.access === ACCESS.UNAVAILABLE) {
    if (row.id === "backend.queues.paused") return `${row.label}: ${MSG.dependencyRedis}`;
    return `${row.label}: ${row.accessReason || "Backend यह setting expose नहीं करता."}`;
  }
  if (row.access === ACCESS.NOT_CONFIGURED) return `${row.label}: ${row.accessReason || MSG.required}`;
  if (row.access !== ACCESS.EDITABLE) return `${row.label}: यह field edit नहीं हो सकता.`;

  if (row.fieldType === "boolean") {
    if (typeof value !== "boolean") return `${row.label}: ${MSG.range} मान्य: ON या OFF.`;
  } else if (row.fieldType === "integer") {
    if (typeof value !== "number" || !Number.isInteger(value)) return `${row.label}: ${MSG.format}`;
    if (value < row.min || value > row.max) return `${row.label}: ${MSG.range} मान्य सीमा: ${row.allowedText}`;
  } else if (row.fieldType === "number") {
    if (typeof value !== "number" || !Number.isFinite(value)) return `${row.label}: ${MSG.format}`;
    if (value < row.min || value > row.max || !isTenth(value)) {
      return `${row.label}: ${MSG.range} मान्य सीमा: ${row.allowedText}`;
    }
  } else if (row.fieldType === "enum") {
    const allowed = (row.options || []).map((option) => option.value);
    const numeric = allowed.length > 0 && allowed.every((option) => typeof option === "number");
    if (numeric && (typeof value !== "number" || !Number.isInteger(value))) return `${row.label}: ${MSG.format}`;
    if (!allowed.includes(value)) return `${row.label}: ${MSG.range} मान्य: ${row.allowedText}`;
  } else if (row.fieldType === "secret") {
    if (typeof value !== "string" || !value.trim()) return `${row.label}: ${MSG.required}`;
    if (value !== value.trim()) return `${row.label}: Key के आगे या पीछे space नहीं होना चाहिए. कुछ भी save नहीं हुआ.`;
    if (value.length < 8 || value.length > 256) return `${row.label}: ${MSG.range} मान्य सीमा: ${row.allowedText}`;
  } else {
    return `${row.label}: यह field edit नहीं हो सकता.`;
  }

  if (value === true && CONTROL_FIELDS[row.id]) {
    const missing = CONTROL_FIELDS[row.id].needs.filter((need) => need !== "monitoring-self" && !dependencyHolds(need, proposed));
    if (missing.length) {
      const labels = missing.map((need) => NEED_LABELS[need] || need).join(", ");
      return `${row.label}: इस setting को ON करने से पहले ${labels} आवश्यक है.`;
    }
  }
  if (row.id === "security.master" && value === true && proposed.emergency === true) {
    return `${row.label}: Emergency Stop clear करना जरूरी है. Master ON नहीं हुआ.`;
  }
  if (row.id === "security.dryRun" && value === true && proposed.emergency === true) {
    return `${row.label}: Emergency Stop active होने पर Dry Run ON नहीं हो सकता.`;
  }
  if (row.id === "gemini.apiEnabled" && value === true) {
    const keyChange = proposed.keyProvided === true;
    const hasKey = proposed.geminiKeyConfigured === true || keyChange;
    if (!hasKey) return `${row.label}: इस setting को ON करने से पहले Gemini API key आवश्यक है.`;
  }
  if (row.id === "security.master" && value === true && proposed.promoteLive) {
    return `${row.label}: LIVE mode इस page से ON नहीं होता.`;
  }
  return "";
}

function confirmationRows(changes, byId) {
  return changes.map((change) => {
    const row = byId.get(change.id);
    const stopping =
      (row.fieldType === "boolean" && change.value === false && row.currentValue === true) ||
      (change.id === "security.emergencyStop" && change.value === true) ||
      (change.id === "backend.queues.paused" && change.value === true);
    return {
      id: change.id,
      label: row.label,
      oldValue: change.id === "gemini.apiKey" ? row.displayValue : row.currentValue,
      newValue: change.id === "gemini.apiKey" ? maskTail(change.value) : change.value,
      oldDisplay: row.displayValue,
      newDisplay: displayFor(row, change.value),
      highImpact: row.highImpact === true || stopping,
      impact: stopping ? MSG.unsafeStop : row.impact || "यह saved configuration बदलता है. Auto-Publish locked रहता है."
    };
  });
}

async function applyControls(changes, actor) {
  const input = { updatedBy: actor || "advanced_settings" };
  for (const change of changes) {
    const spec = CONTROL_FIELDS[change.id];
    if (!spec) continue;
    input[spec.input] = change.value;
  }
  if (Object.keys(input).length === 1) return null;
  return acc.updatePublishingControls(input);
}

async function applyQueuePause(paused) {
  const queues = require("./queue/siteQueue");
  const status = queues.queueConnection && queues.queueConnection.status;
  if (status !== "ready") {
    throw fail(409, "redis_required", `Queue pause: ${MSG.dependencyRedis}`);
  }
  if (paused === true) {
    await queues.siteCheckQueue.pause();
    await queues.heavyTaskQueue.pause();
  } else {
    await queues.siteCheckQueue.resume();
    await queues.heavyTaskQueue.resume();
  }
  return { paused: paused === true };
}

async function applyGemini(changes) {
  const body = {};
  const processing = {};
  const extraction = {};
  let key = null;
  for (const change of changes) {
    if (change.id === "gemini.apiEnabled") body.apiEnabled = change.value;
    if (change.id === "gemini.model") body.model = change.value;
    if (change.id === "gemini.pdfEnabled") processing.pdfEnabled = change.value;
    if (change.id === "gemini.imageEnabled") processing.imageEnabled = change.value;
    if (change.id === "gemini.maxFileMb") processing.maxFileMb = change.value;
    if (change.id === "gemini.timeoutMs") extraction.timeoutMs = change.value;
    if (change.id === "gemini.temperature") extraction.temperature = change.value;
    if (change.id === "gemini.apiKey") key = change.value;
  }
  if (Object.keys(processing).length) body.processing = processing;
  if (Object.keys(extraction).length) body.extraction = extraction;
  let data = null;
  if (Object.keys(body).length) data = await geminiApi.updateConfig(null, body);
  if (key != null) data = await geminiApi.updateKey(null, key);
  return data;
}

async function saveChanges({ changes, confirm, actor }) {
  const list = Array.isArray(changes) ? changes : [];
  const seen = new Set();
  for (const change of list) {
    if (!change || typeof change.id !== "string") throw fail(400, "invalid_change", MSG.required);
    if (seen.has(change.id)) throw fail(400, "duplicate_field", `${change.id} दो बार भेजा गया. कुछ भी save नहीं हुआ.`);
    seen.add(change.id);
    if (change.id === "security.autoPublish" || String(change.id).toUpperCase().includes("AUTO_PUBLISH")) {
      throw fail(403, "auto_publish_locked", "Auto-Publish locked है. कुछ भी save नहीं हुआ.");
    }
  }

  const catalog = await getCatalog();
  const byId = indexFields(catalog);
  const proposed = proposedState(catalog, list);
  proposed.keyProvided = list.some((row) => row.id === "gemini.apiKey" && typeof row.value === "string" && row.value.length >= 8);
  proposed.geminiKeyConfigured = Boolean(catalog.fields.find((row) => row.id === "gemini.apiKey" && row.currentValue));
  proposed.promoteLive = false;

  const errors = [];
  const meaningful = [];
  for (const change of list) {
    const row = byId.get(change.id);
    const message = validateChange(row, change.value, proposed);
    if (message) {
      errors.push({ id: change.id, message });
      continue;
    }
    if (row && row.fieldType !== "secret" && change.value === row.currentValue) continue;
    meaningful.push(change);
  }
  if (errors.length) {
    throw fail(400, "validation_failed", errors[0].message, { fields: errors });
  }
  if (!meaningful.length) {
    return { saved: false, unchanged: true, message: "कोई बदलाव नहीं है.", catalog };
  }

  const confirmation = confirmationRows(meaningful, byId);
  if (confirm !== true) {
    throw fail(409, "confirmation_required", "Save से पहले confirmation जरूरी है. कुछ भी save नहीं हुआ.", {
      confirmation
    });
  }

  const fingerprint = `${actor || "admin"}|${meaningful
    .map((row) => `${row.id}:${row.id === "gemini.apiKey" ? "key" : JSON.stringify(row.value)}`)
    .sort()
    .join("&")}`;
  if (inflight.has(fingerprint)) {
    throw fail(409, "duplicate_submission", "यह save पहले से चल रहा है. दोबारा submit न करें.");
  }
  inflight.add(fingerprint);
  const applied = [];
  try {
    const controlChanges = meaningful.filter((row) => CONTROL_FIELDS[row.id]);
    if (controlChanges.length) {
      await applyControls(controlChanges, actor);
      applied.push(...controlChanges.map((row) => row.id));
    }
    const pause = meaningful.find((row) => row.id === "backend.queues.paused");
    if (pause) {
      await applyQueuePause(pause.value === true);
      applied.push(pause.id);
    }
    const geminiChanges = meaningful.filter((row) => row.id.startsWith("gemini.") && row.id !== "gemini.connectionTest");
    if (geminiChanges.length) {
      await applyGemini(geminiChanges);
      applied.push(...geminiChanges.map((row) => row.id));
    }
    const operationalChanges = meaningful.filter((row) => OPERATIONAL_FIELDS[row.id]);
    let schedulerSync = null;
    if (operationalChanges.length) {
      const patch = {};
      for (const change of operationalChanges) patch[OPERATIONAL_FIELDS[change.id]] = change.value;
      writeOperationalLimits(patch, { updatedBy: actor || "advanced_settings" });
      applied.push(...operationalChanges.map((row) => row.id));
      if (operationalChanges.some((row) => row.id === "backend.scheduler.interval")) {
        schedulerSync = syncSchedulerInterval();
      }
    }
    await recordControlAudit({
      eventType: SECURITY_EVENT_TYPES.CONFIG_CHANGED,
      action: "ADVANCED_SETTINGS_UPDATE",
      actor: actor || "advanced_settings",
      status: "ok",
      result: "SAVED",
      detail: {
        fields: confirmation.map((row) => ({
          id: row.id,
          oldValue: row.id === "gemini.apiKey" ? "masked" : row.oldDisplay,
          newValue: row.id === "gemini.apiKey" ? "replaced" : row.newDisplay
        })),
        scheduler: schedulerSync
          ? {
              appliedNow: schedulerSync.appliedNow === true,
              unchanged: schedulerSync.unchanged === true,
              minutes: schedulerSync.minutes
            }
          : null
      }
    });
    const next = await getCatalog();
    let message = "Configuration save हो गई.";
    if (schedulerSync && schedulerSync.appliedNow === true && schedulerSync.unchanged !== true) {
      message = "Configuration save हो गई. Running scheduler अब नया interval इस्तेमाल कर रहा है. नया cycle अभी start नहीं हुआ.";
    } else if (schedulerSync && schedulerSync.appliedNow !== true) {
      message = "Configuration save हो गई. Scheduler इस process में नहीं चल रहा. Saved interval अगली start या leader lock refresh पर लगेगा. दूसरा scheduler start नहीं हुआ.";
    }
    return {
      saved: true,
      unchanged: false,
      message,
      applied,
      scheduler: schedulerSync,
      confirmation,
      catalog: next
    };
  } finally {
    inflight.delete(fingerprint);
  }
}

async function testRedisConnection() {
  const redis = require("../config/redis");
  if (!redis || redis.isOpen !== true) {
    return {
      ok: false,
      changed: false,
      message: "Redis connection उपलब्ध नहीं है. Configuration नहीं बदली."
    };
  }
  try {
    const probe = await deadline(redis.ping(), 800);
    const pong = !probe.timedOut && !probe.error && (probe.value === "PONG" || probe.value === "pong");
    return {
      ok: pong === true,
      changed: false,
      message: pong
        ? "Redis PING सफल रहा. Configuration नहीं बदली."
        : "Redis connection test असफल रहा. Configuration नहीं बदली."
    };
  } catch {
    return {
      ok: false,
      changed: false,
      message: "Redis connection test असफल रहा. Configuration नहीं बदली."
    };
  }
}

module.exports = {
  ACCESS,
  SECTIONS,
  MSG,
  CAPABILITY_KEYS,
  getCatalog,
  saveChanges,
  testRedisConnection
};
