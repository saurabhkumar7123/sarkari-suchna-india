"use strict";

/**
 * Plain-language operator view. Pure: it only formats data the caller already read.
 * It does not enqueue work, fetch a website, publish, or send Telegram.
 */

const STAGE_DEFS = Object.freeze([
  ["registry", "Website Registry", "वेबसाइट रजिस्ट्री"],
  ["permission", "Monitoring Permission", "जाँच की अनुमति"],
  ["scheduler", "Scheduler", "शेड्यूलर"],
  ["queue", "Queue", "कतार"],
  ["worker", "Worker", "वर्कर"],
  ["liveCheck", "Live Website Check", "लाइव वेबसाइट जाँच"],
  ["detection", "Update Detection", "अपडेट पहचान"],
  ["pipeline", "Recruitment Pipeline", "भर्ती पाइपलाइन"],
  ["openai", "OpenAI Draft Processing", "OpenAI ड्राफ्ट प्रोसेसिंग"],
  ["review", "Admin Review", "एडमिन समीक्षा"],
  ["publish", "Manual Publishing", "मैन्युअल पब्लिश"],
  ["telegram", "Telegram Notification", "टेलीग्राम सूचना"]
]);

function stageById(source, id) {
  const stages = source && Array.isArray(source.stages) ? source.stages : [];
  return stages.find((item) => item.id === id) || null;
}

function countWhere(sources, predicate) {
  return (Array.isArray(sources) ? sources : []).filter(predicate).length;
}

function latestIso(sources, field) {
  let best = null;
  for (const source of sources || []) {
    const value = source && source[field];
    const time = Date.parse(value || "");
    if (!Number.isFinite(time)) continue;
    if (!best || time > Date.parse(best)) best = value;
  }
  return best;
}

function earliestFuture(sources) {
  let best = null;
  for (const source of sources || []) {
    const value = source && source.nextCheckAt;
    const time = Date.parse(value || "");
    if (!Number.isFinite(time)) continue;
    if (!best || time < Date.parse(best)) best = value;
  }
  return best;
}

function card(id, label, hindi, value, reason, extra) {
  return { id, label, hindi, value, reason, ...extra };
}

function buildOperatorCards(input) {
  const flow = input && input.flow ? input.flow : {};
  const sources = Array.isArray(flow.sources) ? flow.sources : [];
  const runtime = flow.runtime || {};
  const flags = runtime.flags || {};
  const lock = runtime.schedulerLock || {};
  const queue = runtime.queue || {};
  const allowlist = runtime.allowlist || {};
  const telegram = input && input.telegram ? input.telegram : { valid: false, configured: false, reason: "configuration_missing" };
  const registered = sources.length;
  const active = countWhere(sources, (source) => source.active === true);
  const allowed = countWhere(sources, (source) => {
    const eligibility = stageById(source, "eligibility");
    return eligibility && eligibility.status === "OK";
  });
  const phantomCount = Array.isArray(allowlist.missingSourceIds) ? allowlist.missingSourceIds.length : 0;
  const workerFlag = flags.WORKER_ACTIVATION_ENABLED === true;
  const workerCount = Number(queue.workerCount);
  const workerConnected = queue.available === true && Number.isFinite(workerCount) && workerCount > 0;
  let workerValue = "बंद है";
  let workerReason = "Worker flag बंद है। कोई जाँच नहीं चलाई गई।";
  if (!queue.available) {
    workerValue = "पता नहीं";
    workerReason = queue.reason || "कतार से वर्कर की स्थिति पढ़ी नहीं जा सकी।";
  } else if (workerFlag && !workerConnected) {
    workerValue = "Worker Not Running";
    workerReason = "Worker flag चालू है, पर कोई वर्कर प्रक्रिया कतार से जुड़ी नहीं है।";
  } else if (workerConnected) {
    workerValue = "चल रहा है";
    workerReason = `${workerCount} वर्कर प्रक्रिया कतार से जुड़ी है।`;
  }
  const schedulerFlag = flags.SCHEDULER_ACTIVATION_ENABLED === true;
  const schedulerRunning = lock.available === true && lock.held === true;
  let schedulerValue = "बंद है";
  let schedulerReason = "Scheduler flag बंद है।";
  if (lock.available !== true) {
    schedulerValue = "पता नहीं";
    schedulerReason = lock.reason || "शेड्यूलर लॉक पढ़ा नहीं जा सका।";
  } else if (schedulerRunning) {
    schedulerValue = "चल रहा है";
    schedulerReason = "शेड्यूलर प्रक्रिया अपना लॉक पकड़े हुए है।";
  } else if (schedulerFlag) {
    schedulerValue = "प्रक्रिया नहीं चल रही";
    schedulerReason = "Scheduler flag चालू है, पर इस समय कोई शेड्यूलर प्रक्रिया लॉक नहीं पकड़े है।";
  }
  const telegramReady = telegram.valid === true && telegram.configured !== false;
  const telegramValue = telegramReady ? "सेट है" : "Telegram Not Configured";
  const telegramReason = telegramReady
    ? "टेलीग्राम क्रेडेंशियल सर्वर पर मौजूद हैं। संदेश इस स्क्रीन से नहीं भेजा गया।"
    : "टेलीग्राम टोकन या चैट आईडी सर्वर पर नहीं है। इसे चालू या स्वस्थ न मानें।";

  return {
    counts: {
      registered,
      active,
      monitoringAllowed: allowed,
      phantomIds: phantomCount,
      blocked: flow.counts && flow.counts.blocked ? flow.counts.blocked : 0
    },
    lastCheck: latestIso(sources, "lastCheckedAt"),
    nextCheck: earliestFuture(sources),
    cards: [
      card("websiteActive", "Website Active", "वेबसाइट चालू", `${active} चालू / ${registered} पंजीकृत`, active ? "चालू वेबसाइटें रजिस्ट्री में हैं। अनुमति अलग से देखी जाती है।" : "कोई वेबसाइट चालू नहीं है।", { flag: null, process: null }),
      card(
        "monitoringAllowed",
        "Monitoring Allowed",
        "ऑटोमैटिक जाँच की अनुमति",
        `${allowed} वेबसाइट`,
        phantomCount
          ? `${phantomCount} अनुमति-नंबर किसी पंजीकृत वेबसाइट से मेल नहीं खाता।`
          : allowlist.valid === false
            ? "अनुमति सूची खाली या गलत है। कोई वेबसाइट अपने आप नहीं जाँची जाएगी।"
            : allowed
              ? "ये वेबसाइटें अनुमति सूची में हैं और चालू हैं।"
              : "किसी चालू वेबसाइट को ऑटोमैटिक जाँच की अनुमति नहीं है।",
        { phantomIds: allowlist.missingSourceIds || [] }
      ),
      card("schedulerRunning", "Scheduler Running", "शेड्यूलर चल रहा है", schedulerValue, schedulerReason, {
        flag: schedulerFlag ? "ON" : "OFF",
        process: schedulerRunning ? "Running" : "Not running"
      }),
      card("workerProcess", "Worker Process Running", "वर्कर प्रक्रिया चल रही है", workerValue, workerReason, {
        flag: workerFlag ? "ON" : "OFF",
        process: workerConnected ? "Running" : "Worker Not Running"
      }),
      card("telegram", "Telegram", "टेलीग्राम", telegramValue, telegramReason, {
        configured: telegramReady === true,
        flag: flags.TELEGRAM_DELIVERY_ENABLED === true ? "ON" : "OFF"
      })
    ]
  };
}

function pipelineStage(id, label, hindi, status, statusLabel, blockedCount, reason, nextAction) {
  return { id, label, hindi, status, statusLabel, blockedCount, reason, nextAction };
}

function buildPipeline(input) {
  const flow = input.flow || {};
  const sources = Array.isArray(flow.sources) ? flow.sources : [];
  const runtime = flow.runtime || {};
  const flags = runtime.flags || {};
  const queue = runtime.queue || {};
  const lock = runtime.schedulerLock || {};
  const telegram = input.telegram || {};
  const openai = input.openai || {};
  const cards = buildOperatorCards(input);
  const registryBlocked = countWhere(sources, (source) => {
    const stage = stageById(source, "registry");
    return stage && stage.status !== "OK";
  });
  const permissionBlocked = countWhere(sources, (source) => {
    const stage = stageById(source, "eligibility");
    return !stage || stage.status !== "OK";
  });
  const schedulerBlocked = schedulerBlockedCount(sources, lock, flags);
  const queueBlocked = queue.available === true ? 0 : sources.length;
  const workerBlocked = queue.available === true && Number(queue.workerCount) > 0 ? 0 : sources.length;
  const liveBlocked = countWhere(sources, (source) => {
    const stage = stageById(source, "crawler");
    return !stage || stage.status === "BLOCKED" || stage.status === "FAILED" || stage.status === "SKIPPED";
  });
  const detectionBlocked = countWhere(sources, (source) => !source.lastCheckedAt);
  const pipelineOff = flags.RECRUITMENT_PIPELINE_ENABLED !== true;
  const openaiBlocked = openai.effectiveProcessing !== true;
  const reviewWaiting = countWhere(sources, (source) => {
    const stage = stageById(source, "review");
    return stage && stage.status === "PENDING";
  });
  const telegramBlocked = telegram.valid !== true;

  const stages = [
    pipelineStage("registry", "Website Registry", "वेबसाइट रजिस्ट्री", registryBlocked ? "BLOCKED" : sources.length ? "READY" : "BLOCKED", registryBlocked ? "अधूरा" : "तैयार", registryBlocked, registryBlocked ? `${registryBlocked} वेबसाइट का नाम, URL या selector अधूरा है।` : `${sources.length} वेबसाइट पंजीकृत हैं।`, registryBlocked ? "Monitoring registry में नाम, URL और selector पूरा करें।" : "कोई कार्रवाई ज़रूरी नहीं।"),
    pipelineStage("permission", "Monitoring Permission", "जाँच की अनुमति", permissionBlocked ? "BLOCKED" : "READY", permissionBlocked ? "रोका गया" : "तैयार", permissionBlocked, permissionBlocked ? `${permissionBlocked} वेबसाइट को ऑटोमैटिक जाँच की अनुमति नहीं है।` : "अनुमति वाली वेबसाइटें आगे जा सकती हैं।", "सफल Verify और चालू स्थिति के बाद ही अनुमति दें। अपने आप अनुमति नहीं मिलती।"),
    pipelineStage("scheduler", "Scheduler", "शेड्यूलर", lock.held === true ? "READY" : flags.SCHEDULER_ACTIVATION_ENABLED === true ? "NOT_RUNNING" : "OFF", lock.held === true ? "चल रहा है" : "नहीं चल रहा", schedulerBlocked, cards.cards.find((item) => item.id === "schedulerRunning").reason, "शेड्यूलर को इस स्क्रीन से चालू नहीं किया गया।"),
    pipelineStage("queue", "Queue", "कतार", queue.available === true ? "READY" : "BLOCKED", queue.available === true ? "जुड़ी है" : "रुकी है", queueBlocked, queue.available === true ? "कतार उपलब्ध है। नई जाँच नहीं डाली गई।" : queue.reason || "कतार उपलब्ध नहीं है।", "Redis कतार ठीक होने तक लाइव जाँच नहीं चलेगी।"),
    pipelineStage("worker", "Worker", "वर्कर", workerBlocked ? "NOT_RUNNING" : "READY", workerBlocked ? "Worker Not Running" : "जुड़ा है", workerBlocked, cards.cards.find((item) => item.id === "workerProcess").reason, workerBlocked ? "अलग वर्कर प्रक्रिया चालू करें। यहाँ से प्रक्रिया शुरू नहीं की गई।" : "वर्कर जुड़ा है।"),
    pipelineStage("liveCheck", "Live Website Check", "लाइव वेबसाइट जाँच", liveBlocked ? "BLOCKED" : "READY", liveBlocked ? "रोका गया" : "आगे बढ़ सकता है", liveBlocked, "लाइव जाँच तभी होती है जब अनुमति, शेड्यूलर, कतार और वर्कर सब तैयार हों। इस अनुरोध ने कोई वेबसाइट नहीं खोली।", "जब तक पिछली रुकावट न हटे, जाँच शुरू न करें।"),
    pipelineStage("detection", "Update Detection", "अपडेट पहचान", detectionBlocked ? "BLOCKED" : "READY", detectionBlocked ? "अभी कोई जाँच दर्ज नहीं" : "इतिहास मौजूद", detectionBlocked, detectionBlocked ? "इन वेबसाइटों की आखिरी जाँच दर्ज नहीं है, इसलिए नया अपडेट भी दर्ज नहीं है।" : "पिछली जाँच का समय दर्ज है।", "लाइव जाँच के बिना नया अपडेट नहीं बनेगा।"),
    pipelineStage("pipeline", "Recruitment Pipeline", "भर्ती पाइपलाइन", pipelineOff ? "OFF" : "READY", pipelineOff ? "बंद" : "चालू", pipelineOff ? sources.length : 0, pipelineOff ? "Recruitment Pipeline बंद है। मिले अपडेट अपने आप भर्ती रिकॉर्ड से नहीं जुड़ेंगे।" : "पाइपलाइन चालू है। पब्लिश अलग है।", "इसे इस काम में चालू नहीं किया गया।"),
    pipelineStage("openai", "OpenAI Draft Processing", "OpenAI ड्राफ्ट प्रोसेसिंग", openaiBlocked ? "OFF" : "READY", openai.effectiveProcessing === true ? "चालू" : openai.statusLabel || "बंद", openaiBlocked ? sources.length : 0, openai.reason || "OpenAI ड्राफ्ट प्रोसेसिंग बंद है।", openai.nextAction || "OpenAI Drafts स्क्रीन देखें। Gemini अलग स्क्रीन है।"),
    pipelineStage("review", "Admin Review", "एडमिन समीक्षा", "NEEDS_APPROVAL", "मैन्युअल YES/NO", reviewWaiting, "समीक्षा हमेशा एडमिन के YES या NO से होती है।", "Review Center में फैसला लें। अपने आप मंज़ूरी नहीं मिलेगी।"),
    pipelineStage("publish", "Manual Publishing", "मैन्युअल पब्लिश", "LOCKED", "Auto-Publish बंद", 0, "Auto-Publish लॉक है। पब्लिश सिर्फ मैन्युअल स्क्रीन से होता है।", "Preview & Publish स्क्रीन का इस्तेमाल करें।"),
    pipelineStage("telegram", "Telegram Notification", "टेलीग्राम सूचना", telegramBlocked ? "NOT_CONFIGURED" : flags.TELEGRAM_DELIVERY_ENABLED === true ? "READY" : "OFF", telegramBlocked ? "Telegram Not Configured" : flags.TELEGRAM_DELIVERY_ENABLED === true ? "सेट है" : "बंद", telegramBlocked ? sources.length : 0, telegramBlocked ? "टेलीग्राम क्रेडेंशियल नहीं हैं। सूचना नहीं भेजी गई।" : "क्रेडेंशियल मौजूद हैं। इस स्क्रीन ने संदेश नहीं भेजा।", "क्रेडेंशियल सर्वर एनवायरनमेंट में रखें। ब्राउज़र में टोकन न लिखें।")
  ];
  return {
    stages,
    blockedStages: stages.filter((item) => item.status !== "READY" && item.status !== "LOCKED" && item.status !== "NEEDS_APPROVAL").map((item) => ({
      id: item.id,
      label: item.label,
      reason: item.reason
    }))
  };
}

function schedulerBlockedCount(sources, lock, flags) {
  if (lock.held === true && flags.SCHEDULER_ACTIVATION_ENABLED === true) {
    return countWhere(sources, (source) => {
      const stage = stageById(source, "scheduler");
      return stage && (stage.status === "BLOCKED" || stage.status === "FAILED");
    });
  }
  return sources.length;
}

function buildReadiness(input) {
  const pipeline = buildPipeline(input);
  const items = pipeline.stages.map((stage) => ({
    id: stage.id,
    label: stage.label,
    hindi: stage.hindi,
    ready: stage.status === "READY" || stage.status === "LOCKED" || stage.status === "NEEDS_APPROVAL",
    status: stage.status,
    statusLabel: stage.statusLabel,
    reason: stage.reason,
    nextAction: stage.nextAction
  }));
  const needsApproval = [
    "Master Control को इस जाँच ने चालू नहीं किया।",
    "LIVE monitoring शुरू नहीं हुई।",
    "Scheduler, Worker, Recruitment Pipeline, OpenAI Draft Processing, Gemini API और Telegram को इस जाँच ने चालू नहीं किया।",
    "Auto-Publish लॉक है।",
    "किसी वेबसाइट को अपने आप अनुमति नहीं दी गई।"
  ];
  return {
    checkedAt: new Date().toISOString(),
    liveMonitoringTriggered: false,
    draftsCreated: false,
    notificationsSent: false,
    items,
    ready: items.filter((item) => item.ready).map((item) => item.label),
    notReady: items.filter((item) => !item.ready).map((item) => ({ id: item.id, label: item.label, reason: item.reason, nextAction: item.nextAction })),
    needsAdministratorApproval: needsApproval
  };
}

module.exports = {
  STAGE_DEFS,
  buildOperatorCards,
  buildPipeline,
  buildReadiness
};
