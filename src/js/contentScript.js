const STATUS_PANEL_ID = "markpdf-status-panel";
const CHUNK_SIZE = 768 * 1024;
const STATUS_POLL_INTERVAL_MS = 1000;

const BACKGROUND_ACTIONS = {
  START: "markpdf:start",
  CHUNK: "markpdf:chunk",
  FINISH: "markpdf:finish",
  STATUS: "markpdf:status",
  CANCEL: "markpdf:cancel",
};

const DEFAULT_CONTENT_SETTINGS = {
  autoConvertPdfUploads: true,
  downloadAfterConversion: false,
};

let forwardingInputChange = false;
let forwardingDrop = false;
let activeConversions = 0;
let hideTimer = null;

function getContentSettings() {
  return new Promise((resolve) => {
    chrome.storage.sync.get(DEFAULT_CONTENT_SETTINGS, (result) => resolve(result));
  });
}

function isPdfFile(file) {
  return file?.type === "application/pdf" || /\.pdf$/i.test(file?.name || "");
}

function readBlobAsBase64(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();

    reader.onload = () => {
      const result = String(reader.result || "");
      resolve(result.slice(result.indexOf(",") + 1));
    };
    reader.onerror = () => reject(reader.error || new Error("读取 PDF 文件失败"));
    reader.readAsDataURL(blob);
  });
}

function sleep(ms) {
  return new Promise((resolve) => {
    window.setTimeout(resolve, ms);
  });
}

function sendExtensionMessage(message) {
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

function ensureStatusPanel() {
  let panel = document.getElementById(STATUS_PANEL_ID);

  if (panel) {
    return panel;
  }

  panel = document.createElement("div");
  panel.id = STATUS_PANEL_ID;
  panel.innerHTML = `
    <div class="markpdf-title">MarkPDF</div>
    <div class="markpdf-detail">准备转换</div>
    <div class="markpdf-progress" aria-hidden="true"><span></span></div>
    <div class="markpdf-actions"></div>
  `;

  const host = document.body || document.documentElement;
  host.appendChild(panel);
  return panel;
}

function updateStatus(detail, percent = null, tone = "working") {
  clearTimeout(hideTimer);
  const panel = ensureStatusPanel();
  const detailNode = panel.querySelector(".markpdf-detail");
  const progressNode = panel.querySelector(".markpdf-progress span");
  const actionsNode = panel.querySelector(".markpdf-actions");

  panel.dataset.tone = tone;
  detailNode.textContent = detail;
  actionsNode.replaceChildren();

  if (typeof percent === "number") {
    progressNode.style.width = `${Math.max(4, Math.min(100, percent))}%`;
  } else {
    progressNode.style.width = "34%";
  }
}

function hideStatusLater(delay = 2200) {
  clearTimeout(hideTimer);
  hideTimer = window.setTimeout(() => {
    if (activeConversions === 0) {
      document.getElementById(STATUS_PANEL_ID)?.remove();
    }
  }, delay);
}

function showErrorStatus(message, actions = []) {
  const panel = ensureStatusPanel();
  const detailNode = panel.querySelector(".markpdf-detail");
  const progressNode = panel.querySelector(".markpdf-progress span");
  const actionsNode = panel.querySelector(".markpdf-actions");

  panel.dataset.tone = "error";
  detailNode.textContent = message;
  progressNode.style.width = "100%";
  actionsNode.replaceChildren();

  actions.forEach((action) => {
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = action.label;
    button.addEventListener("click", action.onClick);
    actionsNode.appendChild(button);
  });
}

function buildFailureActions(error, continueUpload, closePanel) {
  const actions = [];

  if (error.resourceUrl) {
    actions.push({
      label: `打开${error.resourceKind || "结果"}链接`,
      onClick: () => window.open(error.resourceUrl, "_blank", "noopener,noreferrer"),
    });
  }

  actions.push(
    {
      label: "继续上传原 PDF",
      onClick: continueUpload,
    },
    {
      label: "关闭",
      onClick: closePanel,
    }
  );

  return actions;
}

function downloadFile(file) {
  const url = URL.createObjectURL(file);
  const anchor = document.createElement("a");

  anchor.href = url;
  anchor.download = file.name;
  anchor.style.display = "none";
  document.documentElement.appendChild(anchor);
  anchor.click();
  anchor.remove();

  window.setTimeout(() => {
    URL.revokeObjectURL(url);
  }, 1000);
}

async function sendFileChunks(jobId, file, onProgress) {
  let chunkIndex = 0;

  for (let offset = 0; offset < file.size; offset += CHUNK_SIZE) {
    const end = Math.min(offset + CHUNK_SIZE, file.size);
    const base64 = await readBlobAsBase64(file.slice(offset, end));
    const percent = Math.min(35, (end / file.size) * 35);
    const detail = `读取 PDF：${Math.round((end / file.size) * 100)}%`;

    await sendExtensionMessage({
      action: BACKGROUND_ACTIONS.CHUNK,
      jobId,
      index: chunkIndex,
      base64,
      detail,
      percent,
    });

    onProgress(detail, percent);
    chunkIndex += 1;
  }
}

async function pollConversionJob(jobId, onProgress) {
  while (true) {
    const response = await sendExtensionMessage({
      action: BACKGROUND_ACTIONS.STATUS,
      jobId,
    });
    const status = response.status || {};

    if (status.detail) {
      onProgress(status.detail, status.percent);
    }

    if (status.state === "done") {
      return {
        markdown: status.markdown,
        fileName: status.fileName,
      };
    }

    if (status.state === "error") {
      const error = new Error(status.error || status.detail || "PDF 转 Markdown 失败");
      error.resourceUrl = status.resourceUrl || "";
      error.resourceKind = status.resourceKind || "";
      throw error;
    }

    await sleep(STATUS_POLL_INTERVAL_MS);
  }
}

async function cancelConversionJob(jobId) {
  try {
    await sendExtensionMessage({
      action: BACKGROUND_ACTIONS.CANCEL,
      jobId,
    });
  } catch (error) {
    console.warn("MarkPDF cancel failed:", error);
  }
}

async function convertPdfViaBackground(file, onProgress) {
  let jobId = null;

  try {
    const startResponse = await sendExtensionMessage({
      action: BACKGROUND_ACTIONS.START,
      fileMeta: {
        name: file.name,
        size: file.size,
        type: file.type,
        lastModified: file.lastModified,
      },
    });

    jobId = startResponse.jobId;
    onProgress("开始读取 PDF", 3);
    await sendFileChunks(jobId, file, onProgress);
    onProgress("提交 MinerU 转换任务", 36);
    await sendExtensionMessage({
      action: BACKGROUND_ACTIONS.FINISH,
      jobId,
    });

    return pollConversionJob(jobId, onProgress);
  } catch (error) {
    if (jobId) {
      await cancelConversionJob(jobId);
    }

    throw error;
  }
}

function createMarkdownFile(result) {
  return new File([result.markdown], result.fileName, {
    type: "text/markdown",
    lastModified: Date.now(),
  });
}

async function convertFileList(files, settings) {
  const convertedFiles = [];
  const pdfFiles = files.filter(isPdfFile);
  let pdfIndex = 0;

  activeConversions += 1;

  try {
    for (const file of files) {
      if (!isPdfFile(file)) {
        convertedFiles.push(file);
        continue;
      }

      pdfIndex += 1;
      updateStatus(`转换 ${file.name}（${pdfIndex}/${pdfFiles.length}）`, 1);
      const result = await convertPdfViaBackground(file, (detail, percent) => {
        updateStatus(`${file.name}：${detail}`, percent);
      });
      const markdownFile = createMarkdownFile(result);

      convertedFiles.push(markdownFile);

      if (settings.downloadAfterConversion) {
        downloadFile(markdownFile);
      }
    }
  } finally {
    activeConversions -= 1;
  }

  updateStatus("转换完成，正在交给网页上传", 100, "success");
  hideStatusLater();
  return convertedFiles;
}

function buildDataTransfer(files) {
  const dataTransfer = new DataTransfer();

  files.forEach((file) => {
    dataTransfer.items.add(file);
  });

  return dataTransfer;
}

function replayInputChange(input, files) {
  const dataTransfer = buildDataTransfer(files);
  input.files = dataTransfer.files;

  forwardingInputChange = true;
  input.dispatchEvent(new Event("input", { bubbles: true }));
  input.dispatchEvent(new Event("change", { bubbles: true }));
  forwardingInputChange = false;
}

function createDragEventInit(originalEvent, files = []) {
  const dataTransfer = buildDataTransfer(files);

  return {
    bubbles: true,
    cancelable: true,
    composed: true,
    dataTransfer,
    clientX: originalEvent.clientX,
    clientY: originalEvent.clientY,
    screenX: originalEvent.screenX,
    screenY: originalEvent.screenY,
    ctrlKey: originalEvent.ctrlKey,
    shiftKey: originalEvent.shiftKey,
    altKey: originalEvent.altKey,
    metaKey: originalEvent.metaKey,
  };
}

function replayDrop(target, originalEvent, files) {
  const eventInit = createDragEventInit(originalEvent, files);

  forwardingDrop = true;
  target.dispatchEvent(new DragEvent("drop", eventInit));
  forwardingDrop = false;
}

function resetInputSelection(input) {
  try {
    input.value = "";
  } catch (error) {
    const dataTransfer = buildDataTransfer([]);
    input.files = dataTransfer.files;
  }
}

function cancelSuppressedInput(input) {
  resetInputSelection(input);
  forwardingInputChange = true;
  input.dispatchEvent(new Event("cancel", { bubbles: true }));
  forwardingInputChange = false;
}

function dispatchDragCleanupEvent(target, type, originalEvent) {
  const eventInit = createDragEventInit(originalEvent);
  target.dispatchEvent(new DragEvent(type, eventInit));
}

function cancelSuppressedDrop(target, originalEvent) {
  const cleanupTargets = [target, document, window].filter(Boolean);

  forwardingDrop = true;
  cleanupTargets.forEach((cleanupTarget) => {
    dispatchDragCleanupEvent(cleanupTarget, "dragleave", originalEvent);
  });
  dispatchDragCleanupEvent(target, "drop", originalEvent);
  cleanupTargets.forEach((cleanupTarget) => {
    dispatchDragCleanupEvent(cleanupTarget, "dragend", originalEvent);
  });
  forwardingDrop = false;
}

function closeFailurePanel(cancelUpload) {
  try {
    cancelUpload();
  } finally {
    document.getElementById(STATUS_PANEL_ID)?.remove();
  }
}

async function handleInputChange(event) {
  if (forwardingInputChange) {
    return;
  }

  const input = event.target;

  if (!(input instanceof HTMLInputElement) || input.type !== "file") {
    return;
  }

  const files = Array.from(input.files || []);

  if (!files.some(isPdfFile)) {
    return;
  }

  event.preventDefault();
  event.stopImmediatePropagation();

  try {
    const settings = await getContentSettings();

    if (!settings.autoConvertPdfUploads) {
      replayInputChange(input, files);
      return;
    }

    const convertedFiles = await convertFileList(files, settings);
    replayInputChange(input, convertedFiles);
  } catch (error) {
    console.error("MarkPDF input conversion failed:", error);
    showErrorStatus(
      error.message || "PDF 转 Markdown 失败",
      buildFailureActions(
        error,
        () => {
          replayInputChange(input, files);
          document.getElementById(STATUS_PANEL_ID)?.remove();
        },
        () => closeFailurePanel(() => cancelSuppressedInput(input))
      )
    );
  }
}

async function handleDrop(event) {
  if (forwardingDrop) {
    return;
  }

  const files = Array.from(event.dataTransfer?.files || []);

  if (!files.some(isPdfFile)) {
    return;
  }

  event.preventDefault();
  event.stopImmediatePropagation();

  const target = event.target;

  if (!(target instanceof EventTarget)) {
    return;
  }

  try {
    const settings = await getContentSettings();

    if (!settings.autoConvertPdfUploads) {
      replayDrop(target, event, files);
      return;
    }

    const convertedFiles = await convertFileList(files, settings);
    replayDrop(target, event, convertedFiles);
  } catch (error) {
    console.error("MarkPDF drop conversion failed:", error);
    showErrorStatus(
      error.message || "PDF 转 Markdown 失败",
      buildFailureActions(
        error,
        () => {
          replayDrop(target, event, files);
          document.getElementById(STATUS_PANEL_ID)?.remove();
        },
        () => closeFailurePanel(() => cancelSuppressedDrop(target, event))
      )
    );
  }
}

window.addEventListener("change", handleInputChange, true);
window.addEventListener("drop", handleDrop, true);
