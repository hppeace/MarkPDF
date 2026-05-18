globalThis.MarkPDFConverter = (() => {
  const AGENT_BASE_URL = "https://mineru.net/api/v1/agent";
  const STANDARD_FILE_URLS_API = "https://mineru.net/api/v4/file-urls/batch";
  const STANDARD_BATCH_RESULTS_API = "https://mineru.net/api/v4/extract-results/batch";
  const POLL_INTERVAL_MS = 3000;
  const POLL_TIMEOUT_MS = 30 * 60 * 1000;
  const FETCH_RETRY_DELAY_MS = 1500;
  const DOWNLOAD_RETRY_DELAY_MS = 5000;

  function sleep(ms) {
    return new Promise((resolve) => {
      setTimeout(resolve, ms);
    });
  }

  function reportProgress(onProgress, detail, percent = null) {
    if (typeof onProgress === "function") {
      onProgress({ detail, percent });
    }
  }

  function getHostName(url) {
    try {
      return new URL(url).hostname;
    } catch (error) {
      return url;
    }
  }

  function isRetryableStatus(status) {
    return status === 408 || status === 409 || status === 425 || status === 429 || status >= 500;
  }

  async function fetchWithRetry(url, options = {}, retryOptions = {}) {
    const {
      attempts = 3,
      delayMs = FETCH_RETRY_DELAY_MS,
      retryStatuses = isRetryableStatus,
      retryMessage = null,
      onProgress = null,
    } = retryOptions;
    let lastError = null;

    for (let attempt = 1; attempt <= attempts; attempt += 1) {
      try {
        const response = await fetch(url, {
          referrerPolicy: "no-referrer",
          ...options,
        });

        if (response.ok || attempt === attempts || !retryStatuses(response.status)) {
          return response;
        }

        lastError = new Error(`HTTP ${response.status}`);
      } catch (error) {
        lastError = error;

        if (attempt === attempts) {
          break;
        }
      }

      if (retryMessage) {
        reportProgress(onProgress, `${retryMessage}（重试 ${attempt}/${attempts - 1}）`, null);
      }

      await sleep(delayMs);
    }

    if (lastError?.message === "Failed to fetch") {
      throw new Error(`无法连接 ${getHostName(url)}：Failed to fetch`);
    }

    throw lastError || new Error(`无法连接 ${getHostName(url)}`);
  }

  function makeMarkdownFileName(fileName) {
    const cleanName = fileName.replace(/\.[^.]+$/, "");
    return `${cleanName || "document"}.md`;
  }

  function createResourceError(message, resourceUrl, resourceKind) {
    const error = new Error(message);
    error.resourceUrl = resourceUrl;
    error.resourceKind = resourceKind;
    return error;
  }

  function sanitizeDataId(fileName) {
    const safeName = fileName.replace(/[^A-Za-z0-9_.-]/g, "_").slice(0, 64);
    const suffix = Math.random().toString(36).slice(2, 10);
    return `markpdf_${Date.now()}_${suffix}_${safeName}`.slice(0, 128);
  }

  function getApiErrorMessage(data, fallback) {
    return data?.msg || data?.message || data?.error?.message || fallback;
  }

  async function requestJson(url, options = {}) {
    const response = await fetchWithRetry(url, options, {
      attempts: 4,
      delayMs: FETCH_RETRY_DELAY_MS,
    });
    const text = await response.text();
    let data = null;

    if (text) {
      try {
        data = JSON.parse(text);
      } catch (error) {
        throw new Error(`接口返回了非 JSON 内容：${text.slice(0, 120)}`);
      }
    }

    if (!response.ok) {
      throw new Error(getApiErrorMessage(data, `HTTP ${response.status}`));
    }

    if (data?.code !== 0) {
      throw new Error(getApiErrorMessage(data, "MinerU 接口返回失败"));
    }

    return data;
  }

  async function uploadFileToSignedUrl(uploadUrl, fileBlob) {
    const response = await fetchWithRetry(
      uploadUrl,
      {
        method: "PUT",
        body: fileBlob,
      },
      {
        attempts: 3,
        delayMs: FETCH_RETRY_DELAY_MS,
      }
    );

    if (!response.ok) {
      throw new Error(`文件上传失败：HTTP ${response.status}`);
    }
  }

  function buildCommonPayload(settings) {
    return {
      language: settings.mineruLanguage,
      enable_table: Boolean(settings.mineruEnableTable),
      is_ocr: Boolean(settings.mineruIsOcr),
      enable_formula: Boolean(settings.mineruEnableFormula),
    };
  }

  function buildAgentPayload(fileMeta, settings) {
    const payload = {
      ...buildCommonPayload(settings),
      file_name: fileMeta.name,
    };
    const pageRange = settings.mineruPageRange?.trim();

    if (pageRange) {
      payload.page_range = pageRange;
    }

    return payload;
  }

  function buildStandardPayload(fileMeta, settings, dataId) {
    const filePayload = {
      name: fileMeta.name,
      data_id: dataId,
      is_ocr: Boolean(settings.mineruIsOcr),
    };
    const pageRange = settings.mineruPageRange?.trim();

    if (pageRange) {
      filePayload.page_ranges = pageRange;
    }

    return {
      ...buildCommonPayload(settings),
      files: [filePayload],
      model_version: settings.mineruModelVersion || "vlm",
    };
  }

  function getUploadUrl(fileUrlItem) {
    if (typeof fileUrlItem === "string") {
      return fileUrlItem;
    }

    return fileUrlItem?.url || fileUrlItem?.file_url || fileUrlItem?.upload_url || fileUrlItem?.uploadUrl || "";
  }

  function formatState(state) {
    const labels = {
      "waiting-file": "等待文件上传",
      uploading: "文件上传/下载中",
      pending: "排队中",
      running: "解析中",
      converting: "格式转换中",
    };

    return labels[state] || state || "处理中";
  }

  function formatExtractProgress(target) {
    const progress = target.extract_progress;

    if (!progress?.total_pages) {
      return formatState(target.state);
    }

    if (target.state === "running" && progress.extracted_pages >= progress.total_pages) {
      return `页面解析完成，正在生成结果文件（${progress.extracted_pages}/${progress.total_pages} 页）`;
    }

    return `${formatState(target.state)}，${progress.extracted_pages}/${progress.total_pages} 页`;
  }

  async function downloadMarkdown(markdownUrl, onProgress) {
    const response = await fetchWithRetry(
      markdownUrl,
      {},
      {
        attempts: 12,
        delayMs: DOWNLOAD_RETRY_DELAY_MS,
        retryStatuses: (status) => status === 403 || status === 404 || isRetryableStatus(status),
        retryMessage: "Markdown 还不可下载，等待 CDN 同步",
        onProgress,
      }
    );

    if (!response.ok) {
      throw new Error(`Markdown 下载失败：HTTP ${response.status}`);
    }

    return response.text();
  }

  async function pollAgentResult(taskId, onProgress) {
    const deadline = Date.now() + POLL_TIMEOUT_MS;

    while (Date.now() < deadline) {
      const result = await requestJson(`${AGENT_BASE_URL}/parse/${taskId}`);
      const data = result.data || {};

      if (data.state === "done") {
        if (!data.markdown_url) {
          throw new Error("解析完成，但 MinerU 没有返回 markdown_url");
        }

        reportProgress(onProgress, "下载 Markdown 结果", 95);

        try {
          return await downloadMarkdown(data.markdown_url, onProgress);
        } catch (error) {
          throw createResourceError(
            `MinerU 已解析完成，但无法下载 Markdown（${getHostName(data.markdown_url)}）：${error.message}`,
            data.markdown_url,
            "Markdown"
          );
        }
      }

      if (data.state === "failed") {
        throw new Error(data.err_msg || "MinerU 解析失败");
      }

      reportProgress(onProgress, formatState(data.state), null);
      await sleep(POLL_INTERVAL_MS);
    }

    throw new Error("等待 MinerU 解析超时，请稍后重试");
  }

  async function convertWithAgent(fileBlob, fileMeta, settings, onProgress) {
    reportProgress(onProgress, "创建轻量解析任务", 40);
    const createResult = await requestJson(`${AGENT_BASE_URL}/parse/file`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify(buildAgentPayload(fileMeta, settings)),
    });

    const taskId = createResult.data?.task_id;
    const uploadUrl = createResult.data?.file_url;

    if (!taskId || !uploadUrl) {
      throw new Error("MinerU 没有返回 task_id 或 file_url");
    }

    reportProgress(onProgress, "上传 PDF 到 MinerU", 50);
    await uploadFileToSignedUrl(uploadUrl, fileBlob);

    reportProgress(onProgress, "等待 MinerU 解析", 60);
    return pollAgentResult(taskId, onProgress);
  }

  async function pollStandardResult(batchId, dataId, fileName, onProgress) {
    const deadline = Date.now() + POLL_TIMEOUT_MS;

    while (Date.now() < deadline) {
      const result = await requestJson(`${STANDARD_BATCH_RESULTS_API}/${batchId}`, {
        headers: {
          Authorization: `Bearer ${dataId.token}`,
          Accept: "*/*",
        },
      });
      const rawItems = result.data?.extract_result;
      const items = Array.isArray(rawItems) ? rawItems : rawItems ? [rawItems] : [];
      const target =
        items.find((item) => item.data_id === dataId.value) ||
        items.find((item) => item.file_name === fileName) ||
        items[0];

      if (!target) {
        reportProgress(onProgress, "等待任务进入队列", null);
        await sleep(POLL_INTERVAL_MS);
        continue;
      }

      if (target.state === "done") {
        const zipUrl = target.full_zip_url || target.zip_url;

        if (!zipUrl) {
          throw new Error("解析完成，但 MinerU 没有返回 full_zip_url");
        }

        reportProgress(onProgress, "下载解析结果压缩包", 92);

        try {
          return await downloadFullMarkdownFromZip(zipUrl, onProgress);
        } catch (error) {
          throw createResourceError(
            `MinerU 已解析完成，但无法下载结果压缩包（${getHostName(zipUrl)}）：${error.message}`,
            zipUrl,
            "解析结果压缩包"
          );
        }
      }

      if (target.state === "failed") {
        throw new Error(target.err_msg || "MinerU 精准解析失败");
      }

      reportProgress(onProgress, formatExtractProgress(target), null);
      await sleep(POLL_INTERVAL_MS);
    }

    throw new Error("等待 MinerU 精准解析超时，请稍后重试");
  }

  async function convertWithStandard(fileBlob, fileMeta, settings, onProgress) {
    const token = settings.mineruApiToken?.trim();

    if (!token) {
      throw new Error("精准解析模式需要先在扩展弹窗中填写 MinerU API Token");
    }

    const dataIdValue = sanitizeDataId(fileMeta.name);
    reportProgress(onProgress, "申请精准解析上传地址", 40);
    const createResult = await requestJson(STANDARD_FILE_URLS_API, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        Accept: "*/*",
      },
      body: JSON.stringify(buildStandardPayload(fileMeta, settings, dataIdValue)),
    });

    const batchId = createResult.data?.batch_id;
    const uploadUrl = getUploadUrl(createResult.data?.file_urls?.[0]);

    if (!batchId || !uploadUrl) {
      throw new Error("MinerU 没有返回 batch_id 或上传地址");
    }

    reportProgress(onProgress, "上传 PDF 到 MinerU", 50);
    await uploadFileToSignedUrl(uploadUrl, fileBlob);

    reportProgress(onProgress, "等待精准解析结果", 60);
    return pollStandardResult(batchId, { value: dataIdValue, token }, fileMeta.name, onProgress);
  }

  function findEndOfCentralDirectory(bytes) {
    const minOffset = Math.max(0, bytes.length - 65557);

    for (let offset = bytes.length - 22; offset >= minOffset; offset -= 1) {
      if (
        bytes[offset] === 0x50 &&
        bytes[offset + 1] === 0x4b &&
        bytes[offset + 2] === 0x05 &&
        bytes[offset + 3] === 0x06
      ) {
        return offset;
      }
    }

    throw new Error("解析结果不是有效的 zip 文件");
  }

  function decodeZipFileName(bytes, flags) {
    const encoding = flags & 0x0800 ? "utf-8" : "utf-8";
    return new TextDecoder(encoding).decode(bytes);
  }

  async function inflateRaw(bytes) {
    if (typeof DecompressionStream === "undefined") {
      throw new Error("当前浏览器不支持解压 zip，请改用 Agent 轻量解析模式");
    }

    const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("deflate-raw"));
    return new Uint8Array(await new Response(stream).arrayBuffer());
  }

  async function extractMarkdownFromZip(zipBuffer) {
    const bytes = new Uint8Array(zipBuffer);
    const view = new DataView(zipBuffer);
    const eocdOffset = findEndOfCentralDirectory(bytes);
    const entryCount = view.getUint16(eocdOffset + 10, true);
    let centralOffset = view.getUint32(eocdOffset + 16, true);
    const entries = [];

    for (let index = 0; index < entryCount; index += 1) {
      const signature = view.getUint32(centralOffset, true);

      if (signature !== 0x02014b50) {
        throw new Error("zip 中央目录损坏");
      }

      const flags = view.getUint16(centralOffset + 8, true);
      const method = view.getUint16(centralOffset + 10, true);
      const compressedSize = view.getUint32(centralOffset + 20, true);
      const fileNameLength = view.getUint16(centralOffset + 28, true);
      const extraLength = view.getUint16(centralOffset + 30, true);
      const commentLength = view.getUint16(centralOffset + 32, true);
      const localHeaderOffset = view.getUint32(centralOffset + 42, true);
      const nameStart = centralOffset + 46;
      const fileName = decodeZipFileName(bytes.slice(nameStart, nameStart + fileNameLength), flags);

      entries.push({
        fileName,
        method,
        compressedSize,
        localHeaderOffset,
      });

      centralOffset = nameStart + fileNameLength + extraLength + commentLength;
    }

    const markdownEntry =
      entries.find((entry) => /(^|\/)full\.md$/i.test(entry.fileName)) ||
      entries.find((entry) => /\.md$/i.test(entry.fileName));

    if (!markdownEntry) {
      throw new Error("解析结果 zip 中没有找到 Markdown 文件");
    }

    if (view.getUint32(markdownEntry.localHeaderOffset, true) !== 0x04034b50) {
      throw new Error("zip 本地文件头损坏");
    }

    const localNameLength = view.getUint16(markdownEntry.localHeaderOffset + 26, true);
    const localExtraLength = view.getUint16(markdownEntry.localHeaderOffset + 28, true);
    const dataStart = markdownEntry.localHeaderOffset + 30 + localNameLength + localExtraLength;
    const compressedBytes = bytes.slice(dataStart, dataStart + markdownEntry.compressedSize);
    let markdownBytes = compressedBytes;

    if (markdownEntry.method === 8) {
      markdownBytes = await inflateRaw(compressedBytes);
    } else if (markdownEntry.method !== 0) {
      throw new Error(`暂不支持 zip 压缩方式：${markdownEntry.method}`);
    }

    return new TextDecoder("utf-8").decode(markdownBytes);
  }

  async function downloadFullMarkdownFromZip(zipUrl, onProgress) {
    const response = await fetchWithRetry(
      zipUrl,
      {},
      {
        attempts: 12,
        delayMs: DOWNLOAD_RETRY_DELAY_MS,
        retryStatuses: (status) => status === 403 || status === 404 || isRetryableStatus(status),
        retryMessage: "结果文件还不可下载，等待 CDN 同步",
        onProgress,
      }
    );

    if (!response.ok) {
      throw new Error(`解析结果压缩包下载失败：HTTP ${response.status}`);
    }

    return extractMarkdownFromZip(await response.arrayBuffer());
  }

  async function convert({ chunks, fileMeta, settings, onProgress }) {
    const fileBlob = new Blob(chunks);
    const markdown =
      settings.mineruMode === "standard"
        ? await convertWithStandard(fileBlob, fileMeta, settings, onProgress)
        : await convertWithAgent(fileBlob, fileMeta, settings, onProgress);

    return {
      markdown,
      fileName: makeMarkdownFileName(fileMeta.name),
    };
  }

  return {
    convert,
  };
})();
