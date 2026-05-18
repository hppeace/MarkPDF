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

const syncControls = {
  autoConvertPdfUploads: document.getElementById("autoConvertPdfUploads"),
  mineruMode: document.getElementById("mineruMode"),
  mineruLanguage: document.getElementById("mineruLanguage"),
  mineruPageRange: document.getElementById("mineruPageRange"),
  mineruEnableTable: document.getElementById("mineruEnableTable"),
  mineruEnableFormula: document.getElementById("mineruEnableFormula"),
  mineruIsOcr: document.getElementById("mineruIsOcr"),
  mineruModelVersion: document.getElementById("mineruModelVersion"),
  downloadAfterConversion: document.getElementById("downloadAfterConversion"),
};

const localControls = {
  mineruApiToken: document.getElementById("mineruApiToken"),
};

const mineruApiTokenField = document.getElementById("mineruApiTokenField");
const mineruModelVersionField = document.getElementById("mineruModelVersionField");
const saveStatus = document.getElementById("saveStatus");

let saveStatusTimer = null;

function isCheckbox(control) {
  return control instanceof HTMLInputElement && control.type === "checkbox";
}

function readControlValue(control) {
  if (isCheckbox(control)) {
    return control.checked;
  }

  return control.value.trim();
}

function writeControlValue(control, value) {
  if (isCheckbox(control)) {
    control.checked = Boolean(value);
    return;
  }

  control.value = value ?? "";
}

function updateModeVisibility() {
  const isStandard = syncControls.mineruMode.value === "standard";
  mineruApiTokenField.hidden = !isStandard;
  mineruModelVersionField.hidden = !isStandard;
}

function flashSaved(message = "已保存") {
  clearTimeout(saveStatusTimer);
  saveStatus.textContent = message;
  saveStatusTimer = window.setTimeout(() => {
    saveStatus.textContent = "设置会自动保存";
  }, 1200);
}

function loadSettings() {
  chrome.storage.sync.get(DEFAULT_SYNC_SETTINGS, (result) => {
    Object.entries(syncControls).forEach(([key, control]) => {
      writeControlValue(control, result[key]);
    });
    updateModeVisibility();
  });

  chrome.storage.local.get(DEFAULT_LOCAL_SETTINGS, (result) => {
    Object.entries(localControls).forEach(([key, control]) => {
      writeControlValue(control, result[key]);
    });
  });
}

function saveSyncSettings() {
  const settings = {};

  Object.entries(syncControls).forEach(([key, control]) => {
    settings[key] = readControlValue(control);
  });

  chrome.storage.sync.set(settings, () => {
    flashSaved();
  });
  updateModeVisibility();
}

function saveLocalSettings() {
  const settings = {};

  Object.entries(localControls).forEach(([key, control]) => {
    settings[key] = readControlValue(control);
  });

  chrome.storage.local.set(settings, flashSaved);
}

Object.values(syncControls).forEach((control) => {
  control.addEventListener("change", saveSyncSettings);

  if (!isCheckbox(control) && control.tagName !== "SELECT") {
    control.addEventListener("input", saveSyncSettings);
  }
});

Object.values(localControls).forEach((control) => {
  control.addEventListener("change", saveLocalSettings);

  if (!isCheckbox(control) && control.tagName !== "SELECT") {
    control.addEventListener("input", saveLocalSettings);
  }
});

document.addEventListener("DOMContentLoaded", loadSettings);
