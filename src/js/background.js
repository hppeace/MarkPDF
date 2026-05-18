const OFFSCREEN_DOCUMENT_PATH = "offscreen.html";

const PUBLIC_ACTIONS = {
  START: "markpdf:start",
  CHUNK: "markpdf:chunk",
  FINISH: "markpdf:finish",
  STATUS: "markpdf:status",
  CANCEL: "markpdf:cancel",
};

const OFFSCREEN_ACTIONS = {
  START: "markpdf:offscreen:start",
  CHUNK: "markpdf:offscreen:chunk",
  FINISH: "markpdf:offscreen:finish",
  STATUS: "markpdf:offscreen:status",
  CANCEL: "markpdf:offscreen:cancel",
};

const DEFAULT_SYNC_SETTINGS = {
  autoConvertPdfUploads: true,
  mineruMode: "agent",
  mineruLanguage: "ch",
  mineruPageRange: "",
  mineruEnableTable: true,
  mineruEnableFormula: true,
  mineruIsOcr: false,
  mineruModelVersion: "vlm",
  downloadAfterConversion: false,
};

const DEFAULT_LOCAL_SETTINGS = {
  mineruApiToken: "",
};

let creatingOffscreenDocument = null;

function getSyncSettings() {
  return new Promise((resolve) => {
    chrome.storage.sync.get(DEFAULT_SYNC_SETTINGS, (result) => resolve(result));
  });
}

function getLocalSettings() {
  return new Promise((resolve) => {
    chrome.storage.local.get(DEFAULT_LOCAL_SETTINGS, (result) => resolve(result));
  });
}

async function getSettings() {
  const [syncSettings, localSettings] = await Promise.all([getSyncSettings(), getLocalSettings()]);
  return { ...syncSettings, ...localSettings };
}

function getOffscreenUrl() {
  return chrome.runtime.getURL(OFFSCREEN_DOCUMENT_PATH);
}

async function hasOffscreenDocument() {
  if (chrome.offscreen?.hasDocument) {
    return chrome.offscreen.hasDocument();
  }

  if (!chrome.runtime.getContexts) {
    return false;
  }

  const contexts = await chrome.runtime.getContexts({
    contextTypes: ["OFFSCREEN_DOCUMENT"],
    documentUrls: [getOffscreenUrl()],
  });

  return contexts.length > 0;
}

async function ensureOffscreenDocument() {
  if (!chrome.offscreen?.createDocument) {
    throw new Error("当前浏览器不支持 offscreen document，请使用新版 Chrome 或 Edge");
  }

  if (await hasOffscreenDocument()) {
    return;
  }

  if (!creatingOffscreenDocument) {
    creatingOffscreenDocument = chrome.offscreen
      .createDocument({
        url: OFFSCREEN_DOCUMENT_PATH,
        reasons: ["BLOBS"],
        justification: "Run long PDF to Markdown conversion jobs and keep Blob data while MinerU processing completes.",
      })
      .catch((error) => {
        if (/single offscreen document|Only a single/i.test(error.message || "")) {
          return;
        }

        throw error;
      });
  }

  try {
    await creatingOffscreenDocument;
  } finally {
    creatingOffscreenDocument = null;
  }
}

function sendRuntimeMessage(message) {
  return new Promise((resolve, reject) => {
    chrome.runtime.sendMessage(message, (response) => {
      if (chrome.runtime.lastError) {
        reject(new Error(chrome.runtime.lastError.message));
        return;
      }

      if (!response?.ok) {
        reject(new Error(response?.error || "PDF 转 Markdown 后台任务失败"));
        return;
      }

      resolve(response);
    });
  });
}

async function sendToOffscreen(message) {
  await ensureOffscreenDocument();
  return sendRuntimeMessage(message);
}

function forwardToOffscreen(action, message) {
  return sendToOffscreen({
    ...message,
    action,
  });
}

async function handleStart(message) {
  const settings = await getSettings();

  return forwardToOffscreen(OFFSCREEN_ACTIONS.START, {
    fileMeta: message.fileMeta,
    settings,
  });
}

async function handleMessage(message) {
  if (message.action === PUBLIC_ACTIONS.START) {
    return handleStart(message);
  }

  if (message.action === PUBLIC_ACTIONS.CHUNK) {
    return forwardToOffscreen(OFFSCREEN_ACTIONS.CHUNK, message);
  }

  if (message.action === PUBLIC_ACTIONS.FINISH) {
    return forwardToOffscreen(OFFSCREEN_ACTIONS.FINISH, message);
  }

  if (message.action === PUBLIC_ACTIONS.STATUS) {
    return forwardToOffscreen(OFFSCREEN_ACTIONS.STATUS, message);
  }

  if (message.action === PUBLIC_ACTIONS.CANCEL) {
    return forwardToOffscreen(OFFSCREEN_ACTIONS.CANCEL, message);
  }

  return null;
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!Object.values(PUBLIC_ACTIONS).includes(message?.action)) {
    return;
  }

  handleMessage(message)
    .then((response) => {
      sendResponse(response || { ok: true });
    })
    .catch((error) => {
      sendResponse({ ok: false, error: error.message || "PDF 转 Markdown 后台任务失败" });
    });

  return true;
});
