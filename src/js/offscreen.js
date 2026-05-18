const OFFSCREEN_ACTIONS = {
  START: "markpdf:offscreen:start",
  CHUNK: "markpdf:offscreen:chunk",
  FINISH: "markpdf:offscreen:finish",
  STATUS: "markpdf:offscreen:status",
  CANCEL: "markpdf:offscreen:cancel",
};

const JOB_TTL_MS = 60 * 60 * 1000;
const DONE_JOB_TTL_MS = 5 * 60 * 1000;

const jobs = new Map();

function createJobId() {
  const suffix = Math.random().toString(36).slice(2, 10);
  return `markpdf_${Date.now()}_${suffix}`;
}

function base64ToUint8Array(base64) {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);

  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }

  return bytes;
}

function getJob(jobId) {
  const job = jobs.get(jobId);

  if (!job) {
    throw new Error("转换任务已失效，请重新上传 PDF");
  }

  return job;
}

function setJobStatus(job, patch) {
  job.status = {
    ...job.status,
    ...patch,
    updatedAt: Date.now(),
  };
}

function serializeStatus(job) {
  return {
    ...job.status,
    jobId: job.jobId,
  };
}

function cleanupJobs() {
  const now = Date.now();

  jobs.forEach((job, jobId) => {
    const ttl = job.status.state === "done" || job.status.state === "error" ? DONE_JOB_TTL_MS : JOB_TTL_MS;

    if (now - job.status.updatedAt > ttl) {
      jobs.delete(jobId);
    }
  });
}

async function startConversion(job) {
  setJobStatus(job, {
    state: "converting",
    detail: "提交 MinerU 转换任务",
    percent: 36,
  });

  try {
    const result = await MarkPDFConverter.convert({
      chunks: job.chunks,
      fileMeta: job.fileMeta,
      settings: job.settings,
      onProgress: ({ detail, percent }) => {
        setJobStatus(job, {
          state: "converting",
          detail,
          percent,
        });
      },
    });

    job.chunks = [];
    setJobStatus(job, {
      state: "done",
      detail: "转换完成",
      percent: 100,
      markdown: result.markdown,
      fileName: result.fileName,
    });
  } catch (error) {
    job.chunks = [];
    setJobStatus(job, {
      state: "error",
      detail: error.message || "PDF 转 Markdown 失败",
      percent: 100,
      error: error.message || "PDF 转 Markdown 失败",
      resourceUrl: error.resourceUrl || "",
      resourceKind: error.resourceKind || "",
    });
  }
}

function handleStart(message) {
  cleanupJobs();

  const jobId = createJobId();
  const job = {
    jobId,
    fileMeta: message.fileMeta,
    settings: message.settings,
    chunks: [],
    isConverting: false,
    status: {
      state: "receiving",
      detail: "准备读取 PDF",
      percent: 0,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    },
  };

  jobs.set(jobId, job);
  return { ok: true, jobId };
}

function handleChunk(message) {
  const job = getJob(message.jobId);

  if (job.isConverting) {
    throw new Error("转换已开始，不能继续写入 PDF 分块");
  }

  const bytes = base64ToUint8Array(message.base64);
  job.chunks[message.index] = bytes;
  setJobStatus(job, {
    state: "receiving",
    detail: message.detail || "读取 PDF",
    percent: message.percent,
  });

  return { ok: true };
}

function handleFinish(message) {
  const job = getJob(message.jobId);

  if (!job.isConverting) {
    job.isConverting = true;
    startConversion(job);
  }

  return { ok: true };
}

function handleStatus(message) {
  const job = getJob(message.jobId);
  return { ok: true, status: serializeStatus(job) };
}

function handleCancel(message) {
  jobs.delete(message.jobId);
  return { ok: true };
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!Object.values(OFFSCREEN_ACTIONS).includes(message?.action)) {
    return;
  }

  try {
    if (message.action === OFFSCREEN_ACTIONS.START) {
      sendResponse(handleStart(message));
      return;
    }

    if (message.action === OFFSCREEN_ACTIONS.CHUNK) {
      sendResponse(handleChunk(message));
      return;
    }

    if (message.action === OFFSCREEN_ACTIONS.FINISH) {
      sendResponse(handleFinish(message));
      return;
    }

    if (message.action === OFFSCREEN_ACTIONS.STATUS) {
      sendResponse(handleStatus(message));
      return;
    }

    if (message.action === OFFSCREEN_ACTIONS.CANCEL) {
      sendResponse(handleCancel(message));
    }
  } catch (error) {
    sendResponse({ ok: false, error: error.message || "PDF 转 Markdown 失败" });
  }
});
