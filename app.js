(function (global) {
  "use strict";

  const DATASET_KEY = "reqeval.dataset.v1";
  const PROGRESS_KEY = "reqeval.progress.v1";

  const INPUT_COLUMNS = [
    "pair_id",
    "repository",
    "issue_title",
    "requirement_a",
    "requirement_b",
  ];

  const RATING_COLUMNS = [
    "functional_fidelity_a",
    "functional_fidelity_b",
    "lack_of_invented_details_a",
    "lack_of_invented_details_b",
  ];

  const EXPORT_COLUMNS = INPUT_COLUMNS.concat([
    "annotator_id",
    "functional_fidelity_a",
    "functional_fidelity_b",
    "lack_of_invented_details_a",
    "lack_of_invented_details_b",
  ]);

  const CRITERIA = [
    {
      key: "ff",
      label: "Functional Fidelity",
      help: "Match to the requested functionality in the issue title.",
      titles: [
        "0 — contradicts or misses the requested functionality",
        "1 — captures only a minor fragment",
        "2 — captures the main request with a material gap",
        "3 — faithful, with minor imprecision",
        "4 — faithfully preserves the central request",
      ],
    },
    {
      key: "inv",
      label: "Lack of Invented Details",
      help: "Absence of unsupported functionality, constraints, entities or behavior.",
      titles: [
        "0 — adds major unsupported functionality or constraints",
        "1 — adds substantial unsupported behavior",
        "2 — adds a material but limited unsupported detail",
        "3 — adds only a minor plausible implication",
        "4 — adds no unsupported details",
      ],
    },
  ];

  const SCALE = [
    { value: "0", label: "0" },
    { value: "1", label: "1" },
    { value: "2", label: "2" },
    { value: "3", label: "3" },
    { value: "4", label: "4" },
  ];

  const RATING_VALUES = new Set(["0", "1", "2", "3", "4"]);

  const state = {
    initialized: false,
    dataset: null,
    annotatorId: "",
    currentIndex: 0,
    annotations: {},
    elements: null,
    statusTimer: null,
  };

  // ---------------------------------------------------------------------------
  // CSV parsing and serialization
  // ---------------------------------------------------------------------------

  function parseCSV(text) {
    if (typeof text !== "string") {
      throw new TypeError("CSV input must be a string.");
    }

    let source = text;
    if (source.charCodeAt(0) === 0xfeff) {
      source = source.slice(1);
    }

    const rows = [];
    let row = [];
    let field = "";
    let inQuotes = false;
    let started = false;
    let index = 0;

    function pushRow() {
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
    }

    while (index < source.length) {
      started = true;
      const character = source[index];

      if (inQuotes) {
        if (character === '"') {
          if (source[index + 1] === '"') {
            field += '"';
            index += 2;
            continue;
          }
          inQuotes = false;
          index += 1;
          continue;
        }
        field += character;
        index += 1;
        continue;
      }

      if (character === '"') {
        if (field.length === 0) {
          inQuotes = true;
        } else {
          field += character;
        }
        index += 1;
        continue;
      }

      if (character === ",") {
        row.push(field);
        field = "";
        index += 1;
        continue;
      }

      if (character === "\r") {
        if (source[index + 1] === "\n") {
          index += 1;
        }
        pushRow();
        index += 1;
        continue;
      }

      if (character === "\n") {
        pushRow();
        index += 1;
        continue;
      }

      field += character;
      index += 1;
    }

    if (inQuotes) {
      throw new Error("Unterminated quoted field in CSV.");
    }

    if (started && (field !== "" || row.length > 0)) {
      row.push(field);
      rows.push(row);
    }

    return rows;
  }

  function normalizeHeader(value) {
    return String(value == null ? "" : value)
      .replace(/^\uFEFF/, "")
      .trim()
      .toLowerCase();
  }

  function buildHeaderIndex(rows, requiredColumns) {
    const header = rows[0].map(normalizeHeader);
    const seen = new Set();
    for (const name of header) {
      if (seen.has(name)) {
        throw new Error("The CSV header contains duplicate column names.");
      }
      seen.add(name);
    }

    const index = Object.create(null);
    header.forEach((name, position) => {
      index[name] = position;
    });

    const missing = requiredColumns.filter((name) => !(name in index));
    if (missing.length > 0) {
      throw new Error(
        "The CSV is missing required column(s): " + missing.join(", ") + "."
      );
    }
    return index;
  }

  function parsePairsCSV(text) {
    const rows = parseCSV(text);
    if (rows.length === 0) {
      throw new Error("The pairs CSV is empty.");
    }
    const index = buildHeaderIndex(rows, INPUT_COLUMNS);

    const pairs = [];
    const seen = new Set();
    for (let position = 1; position < rows.length; position += 1) {
      const row = rows[position];
      if (row.every((value) => value === "")) {
        continue;
      }

      const pairId = String(row[index.pair_id] || "").trim();
      if (!pairId) {
        throw new Error("Line " + (position + 1) + ": pair_id is empty.");
      }
      if (seen.has(pairId)) {
        throw new Error("Line " + (position + 1) + ": duplicate pair_id " + pairId + ".");
      }
      seen.add(pairId);

      pairs.push({
        pair_id: pairId,
        repository: row[index.repository] == null ? "" : row[index.repository],
        issue_title: row[index.issue_title] == null ? "" : row[index.issue_title],
        requirement_a: row[index.requirement_a] == null ? "" : row[index.requirement_a],
        requirement_b: row[index.requirement_b] == null ? "" : row[index.requirement_b],
      });
    }

    if (pairs.length === 0) {
      throw new Error("The pairs CSV contains no data rows.");
    }
    return pairs;
  }

  function parseRatingValue(raw, lineNumber) {
    const value = String(raw == null ? "" : raw).trim();
    if (value === "") {
      return "";
    }
    if (/^[0-4]$/.test(value)) {
      return value;
    }
    throw new Error(
      "Line " +
        lineNumber +
        ': invalid rating "' +
        value +
        '". Use an integer from 0 to 4, or leave blank.'
    );
  }

  function parseResumeCSV(text, validPairIds) {
    const rows = parseCSV(text);
    if (rows.length === 0) {
      throw new Error("The resume CSV is empty.");
    }
    const index = buildHeaderIndex(rows, ["pair_id"].concat(RATING_COLUMNS));

    const annotations = {};
    const seen = new Set();
    const unknown = [];
    const annotatorIds = new Set();

    for (let position = 1; position < rows.length; position += 1) {
      const row = rows[position];
      if (row.every((value) => value === "")) {
        continue;
      }

      const pairId = String(row[index.pair_id] || "").trim();
      if (!pairId) {
        throw new Error("Line " + (position + 1) + ": pair_id is empty.");
      }
      if (!validPairIds.has(pairId)) {
        unknown.push(pairId);
        continue;
      }
      if (seen.has(pairId)) {
        throw new Error("Line " + (position + 1) + ": duplicate pair_id " + pairId + ".");
      }
      seen.add(pairId);

      const annotation = {
        ffA: parseRatingValue(row[index.functional_fidelity_a], position + 1),
        ffB: parseRatingValue(row[index.functional_fidelity_b], position + 1),
        invA: parseRatingValue(row[index.lack_of_invented_details_a], position + 1),
        invB: parseRatingValue(row[index.lack_of_invented_details_b], position + 1),
      };

      if (annotation.ffA || annotation.ffB || annotation.invA || annotation.invB) {
        annotations[pairId] = annotation;
      }

      if ("annotator_id" in index) {
        const annotatorId = String(row[index.annotator_id] || "").trim();
        if (annotatorId) {
          annotatorIds.add(annotatorId);
        }
      }
    }

    if (unknown.length > 0) {
      const sample = unknown.slice(0, 5).join(", ");
      throw new Error(
        "The resume CSV contains " +
          unknown.length +
          " pair_id(s) that are not in the pairs CSV: " +
          sample +
          (unknown.length > 5 ? ", ..." : "") +
          "."
      );
    }

    return {
      annotations: annotations,
      importedCount: Object.keys(annotations).length,
      annotatorIds: Array.from(annotatorIds),
      rowCount: Math.max(0, rows.length - 1),
    };
  }

  function csvEscape(value) {
    const text = value == null ? "" : String(value);
    if (/[",\r\n]/.test(text) || /^[ \t]|[ \t]$/.test(text)) {
      return '"' + text.replace(/"/g, '""') + '"';
    }
    return text;
  }

  function toCSV(columns, rows) {
    const lines = [columns.map(csvEscape).join(",")];
    for (const row of rows) {
      lines.push(columns.map((_, position) => csvEscape(row[position])).join(","));
    }
    return lines.join("\n") + "\n";
  }

  function buildExportRows(pairs, annotations, annotatorId) {
    return pairs.map((pair) => {
      const annotation = annotations[pair.pair_id] || {};
      return [
        pair.pair_id,
        pair.repository,
        pair.issue_title,
        pair.requirement_a,
        pair.requirement_b,
        annotatorId,
        annotation.ffA == null ? "" : annotation.ffA,
        annotation.ffB == null ? "" : annotation.ffB,
        annotation.invA == null ? "" : annotation.invA,
        annotation.invB == null ? "" : annotation.invB,
      ];
    });
  }

  function isPairComplete(annotation) {
    if (!annotation) {
      return false;
    }
    return ["ffA", "ffB", "invA", "invB"].every((field) =>
      RATING_VALUES.has(annotation[field])
    );
  }

  function fnv1a64(text) {
    let hash = 0xcbf29ce484222325n;
    for (let index = 0; index < text.length; index += 1) {
      hash ^= BigInt(text.charCodeAt(index));
      hash = BigInt.asUintN(64, hash * 0x100000001b3n);
    }
    return hash.toString(16).padStart(16, "0");
  }

  function datasetFingerprint(pairs) {
    const parts = pairs.map((pair) =>
      [
        pair.pair_id,
        pair.repository,
        pair.issue_title,
        pair.requirement_a,
        pair.requirement_b,
      ].join("\u0000")
    );
    return fnv1a64(parts.join("\u0001"));
  }

  // ---------------------------------------------------------------------------
  // Browser-only helpers
  // ---------------------------------------------------------------------------

  function storageGet(key) {
    try {
      return global.localStorage.getItem(key);
    } catch (error) {
      return null;
    }
  }

  function storageSet(key, value) {
    try {
      global.localStorage.setItem(key, value);
      return true;
    } catch (error) {
      return false;
    }
  }

  function storageRemove(key) {
    try {
      global.localStorage.removeItem(key);
    } catch (error) {
      // Ignore unavailable storage; the in-memory session still works.
    }
  }

  function readJSON(key) {
    const raw = storageGet(key);
    if (!raw) {
      return null;
    }
    try {
      return JSON.parse(raw);
    } catch (error) {
      storageRemove(key);
      return null;
    }
  }

  function readFileText(file) {
    return new Promise((resolve, reject) => {
      const reader = new global.FileReader();
      reader.onload = () => resolve(String(reader.result == null ? "" : reader.result));
      reader.onerror = () => reject(new Error("Could not read " + file.name + "."));
      reader.readAsText(file, "utf-8");
    });
  }

  function normalizeStoredRating(value) {
    const text = String(value == null ? "" : value);
    return RATING_VALUES.has(text) ? text : "";
  }

  function normalizeAnnotations(raw, pairs) {
    const validIds = new Set(pairs.map((pair) => pair.pair_id));
    const normalized = {};
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      return normalized;
    }
    for (const pairId of Object.keys(raw)) {
      const annotation = raw[pairId];
      if (!validIds.has(pairId) || !annotation || typeof annotation !== "object") {
        continue;
      }
      normalized[pairId] = {
        ffA: normalizeStoredRating(annotation.ffA),
        ffB: normalizeStoredRating(annotation.ffB),
        invA: normalizeStoredRating(annotation.invA),
        invB: normalizeStoredRating(annotation.invB),
      };
    }
    return normalized;
  }

  function validatePairs(pairs) {
    if (!Array.isArray(pairs) || pairs.length === 0) {
      throw new Error("No pairs were loaded.");
    }
    const seen = new Set();
    return pairs.map((pair, position) => {
      if (!pair || typeof pair !== "object") {
        throw new Error("Invalid pair at position " + (position + 1) + ".");
      }
      const pairId = String(pair.pair_id == null ? "" : pair.pair_id).trim();
      if (!pairId) {
        throw new Error("Pair at position " + (position + 1) + " has no pair_id.");
      }
      if (seen.has(pairId)) {
        throw new Error("Duplicate pair_id " + pairId + ".");
      }
      seen.add(pairId);
      return {
        pair_id: pairId,
        repository: pair.repository == null ? "" : String(pair.repository),
        issue_title: pair.issue_title == null ? "" : String(pair.issue_title),
        requirement_a: pair.requirement_a == null ? "" : String(pair.requirement_a),
        requirement_b: pair.requirement_b == null ? "" : String(pair.requirement_b),
      };
    });
  }

  function clampIndex(value, maximum) {
    if (!Number.isFinite(value)) {
      return 0;
    }
    return Math.max(0, Math.min(maximum, Math.trunc(value)));
  }

  // ---------------------------------------------------------------------------
  // Application state
  // ---------------------------------------------------------------------------

  function currentPair() {
    if (!state.dataset || !state.dataset.pairs.length) {
      return null;
    }
    return state.dataset.pairs[state.currentIndex] || null;
  }

  function ensureAnnotation(pairId) {
    if (!state.annotations[pairId]) {
      state.annotations[pairId] = {
        ffA: "",
        ffB: "",
        invA: "",
        invB: "",
      };
    }
    return state.annotations[pairId];
  }

  function completionCount() {
    if (!state.dataset) {
      return 0;
    }
    return state.dataset.pairs.filter((pair) =>
      isPairComplete(state.annotations[pair.pair_id])
    ).length;
  }

  function saveDataset() {
    if (!state.dataset) {
      return;
    }
    const payload = {
      version: 1,
      fingerprint: state.dataset.fingerprint,
      fileName: state.dataset.fileName,
      pairs: state.dataset.pairs,
      loadedAt: new Date().toISOString(),
    };
    if (!storageSet(DATASET_KEY, JSON.stringify(payload))) {
      setStatus("Local storage is unavailable or full; progress may not survive a reload.", 6000);
    }
  }

  function saveProgress() {
    if (!state.dataset) {
      return;
    }
    const payload = {
      version: 1,
      annotatorId: state.annotatorId,
      fingerprint: state.dataset.fingerprint,
      currentIndex: state.currentIndex,
      annotations: state.annotations,
      updatedAt: new Date().toISOString(),
    };
    if (!storageSet(PROGRESS_KEY, JSON.stringify(payload))) {
      setStatus("Local storage is unavailable or full; progress may not survive a reload.", 6000);
    }
  }

  function clearStoredSession() {
    storageRemove(DATASET_KEY);
    storageRemove(PROGRESS_KEY);
  }

  function setStatus(text, duration) {
    const elements = state.elements;
    if (!elements) {
      return;
    }
    elements.saveStatus.textContent = text;
    if (state.statusTimer) {
      global.clearTimeout(state.statusTimer);
    }
    const timeout = duration == null ? 2200 : duration;
    state.statusTimer = global.setTimeout(() => {
      if (elements.saveStatus.textContent === text) {
        elements.saveStatus.textContent = "";
      }
    }, timeout);
  }

  function updateProgress() {
    const elements = state.elements;
    if (!elements || !state.dataset) {
      return;
    }
    const total = state.dataset.pairs.length;
    const complete = completionCount();
    const percentage = total === 0 ? 0 : Math.round((complete / total) * 100);
    elements.completionProgress.textContent =
      "Completed " + complete + " of " + total;
    elements.completionBar.style.width = percentage + "%";
  }

  function setRequirementText(element, text) {
    const value = text == null ? "" : String(text);
    element.textContent = value === "" ? "(empty requirement)" : value;
    element.classList.toggle("is-empty", value === "");
  }

  function renderPair() {
    const elements = state.elements;
    const pair = currentPair();
    if (!elements || !pair) {
      return;
    }

    const total = state.dataset.pairs.length;
    elements.repository.textContent = pair.repository || "Not provided";
    elements.issueTitle.textContent = pair.issue_title || "Not provided";
    setRequirementText(elements.requirementA, pair.requirement_a);
    setRequirementText(elements.requirementB, pair.requirement_b);

    const annotation = state.annotations[pair.pair_id] || {};
    for (const input of elements.annotationView.querySelectorAll(
      'input[type="radio"][data-side]'
    )) {
      const field = input.dataset.criterion + input.dataset.side.toUpperCase();
      input.checked = annotation[field] === input.value;
    }

    elements.pageProgress.textContent =
      "Pair " + (state.currentIndex + 1) + " of " + total;
    elements.prevButton.disabled = state.currentIndex === 0;
    elements.nextButton.disabled = state.currentIndex === total - 1;
    updateProgress();
  }

  function goToPair(index) {
    if (!state.dataset) {
      return;
    }
    state.currentIndex = clampIndex(index, state.dataset.pairs.length - 1);
    saveProgress();
    renderPair();
    if (typeof global.scrollTo === "function") {
      global.scrollTo(0, 0);
    }
  }

  function showAnnotation() {
    const elements = state.elements;
    if (!elements) {
      return;
    }
    elements.setupView.hidden = true;
    elements.annotationView.hidden = false;
    elements.setupMessage.textContent = "";
    renderPair();
    if (typeof global.scrollTo === "function") {
      global.scrollTo(0, 0);
    }
  }

  function showSetup(message, tone) {
    const elements = state.elements;
    if (!elements) {
      return;
    }
    elements.annotationView.hidden = true;
    elements.setupView.hidden = false;
    elements.setupMessage.textContent = message || "";
    elements.setupMessage.classList.toggle("ok", tone === "ok");
    elements.saveStatus.textContent = "";
    if (state.statusTimer) {
      global.clearTimeout(state.statusTimer);
      state.statusTimer = null;
    }
    if (state.annotatorId) {
      elements.annotatorId.value = state.annotatorId;
    }
    if (typeof global.scrollTo === "function") {
      global.scrollTo(0, 0);
    }
  }

  function startSession(options) {
    if (!options || typeof options !== "object") {
      throw new Error("Session options are required.");
    }
    const annotatorId = String(options.annotatorId == null ? "" : options.annotatorId).trim();
    if (!annotatorId) {
      throw new Error("An annotator ID is required.");
    }
    const pairs = validatePairs(options.pairs);
    const annotations = normalizeAnnotations(options.annotations, pairs);

    state.dataset = {
      pairs: pairs,
      fingerprint: datasetFingerprint(pairs),
      fileName: options.fileName || "annotation_input.csv",
    };
    state.annotatorId = annotatorId;
    state.currentIndex = 0;
    state.annotations = annotations;

    saveDataset();
    saveProgress();
    showAnnotation();
    return state.dataset;
  }

  function restoreSession() {
    const dataset = readJSON(DATASET_KEY);
    const progress = readJSON(PROGRESS_KEY);
    if (!dataset || !progress) {
      if (!dataset) {
        storageRemove(PROGRESS_KEY);
      }
      if (!progress) {
        storageRemove(DATASET_KEY);
      }
      return false;
    }
    if (
      !Array.isArray(dataset.pairs) ||
      dataset.pairs.length === 0 ||
      typeof dataset.fingerprint !== "string" ||
      !progress ||
      progress.fingerprint !== dataset.fingerprint ||
      typeof progress.annotatorId !== "string" ||
      !progress.annotatorId.trim()
    ) {
      clearStoredSession();
      return false;
    }

    let pairs;
    try {
      pairs = validatePairs(dataset.pairs);
    } catch (error) {
      clearStoredSession();
      return false;
    }
    if (datasetFingerprint(pairs) !== dataset.fingerprint) {
      clearStoredSession();
      return false;
    }

    state.dataset = {
      pairs: pairs,
      fingerprint: dataset.fingerprint,
      fileName: dataset.fileName || "stored session",
    };
    state.annotatorId = progress.annotatorId.trim();
    state.currentIndex = clampIndex(
      Number(progress.currentIndex),
      pairs.length - 1
    );
    state.annotations = normalizeAnnotations(progress.annotations, pairs);
    saveProgress();
    showAnnotation();
    return true;
  }

  // ---------------------------------------------------------------------------
  // UI construction and event handlers
  // ---------------------------------------------------------------------------

  function buildRatings() {
    const elements = state.elements;
    if (!elements) {
      return;
    }
    elements.ratingsA.replaceChildren();
    elements.ratingsB.replaceChildren();

    const buildForSide = (side, container) => {
      for (const criterion of CRITERIA) {
        const fieldset = document.createElement("fieldset");
        fieldset.className = "criterion";

        const legend = document.createElement("legend");
        legend.textContent = criterion.label;

        const help = document.createElement("p");
        help.className = "criterion-help";
        help.textContent = criterion.help;

        const scale = document.createElement("div");
        scale.className = "scale";

        for (const option of SCALE) {
          const label = document.createElement("label");
          label.className = "scale-option";

          const input = document.createElement("input");
          input.type = "radio";
          input.name = criterion.key + "-" + side;
          input.value = option.value;
          input.dataset.criterion = criterion.key;
          input.dataset.side = side;
          input.addEventListener("change", handleRatingChange);

          const span = document.createElement("span");
          span.textContent = option.label;
          span.title = criterion.titles[Number(option.value)];

          label.append(input, span);
          scale.append(label);
        }

        fieldset.append(legend, help, scale);
        container.append(fieldset);
      }
    };

    buildForSide("a", elements.ratingsA);
    buildForSide("b", elements.ratingsB);
  }

  function handleRatingChange(event) {
    const input = event.target;
    if (!input.checked) {
      return;
    }
    const pair = currentPair();
    if (!pair) {
      return;
    }
    const annotation = ensureAnnotation(pair.pair_id);
    annotation[input.dataset.criterion + input.dataset.side.toUpperCase()] = input.value;
    saveProgress();
    updateProgress();
    setStatus("Saved locally.");
  }


  function handlePrevious() {
    goToPair(state.currentIndex - 1);
  }

  function handleNext() {
    goToPair(state.currentIndex + 1);
  }

  async function handleSetupSubmit(event) {
    event.preventDefault();
    const elements = state.elements;
    if (!elements) {
      return;
    }

    const annotatorId = elements.annotatorId.value.trim();
    if (!annotatorId) {
      showSetup("Enter an annotator ID before starting.");
      elements.annotatorId.focus();
      return;
    }

    const pairsFile = elements.pairsFile.files && elements.pairsFile.files[0];
    if (!pairsFile) {
      showSetup("Select the pairs CSV file before starting.");
      elements.pairsFile.focus();
      return;
    }
    const resumeFile = elements.resumeFile.files && elements.resumeFile.files[0];

    elements.startButton.disabled = true;
    elements.startButton.textContent = "Loading...";
    elements.setupMessage.textContent = "";
    elements.setupMessage.classList.remove("ok");

    try {
      const pairs = parsePairsCSV(await readFileText(pairsFile));
      let annotations = {};
      let warning = "";

      if (resumeFile) {
        const result = parseResumeCSV(
          await readFileText(resumeFile),
          new Set(pairs.map((pair) => pair.pair_id))
        );
        annotations = result.annotations;
        if (
          result.annotatorIds.length > 0 &&
          !result.annotatorIds.includes(annotatorId)
        ) {
          warning =
            "Loaded " +
            result.importedCount +
            " annotation(s) exported by " +
            result.annotatorIds.join(", ") +
            '; this session will export as "' +
            annotatorId +
            '".';
        }
      }

      startSession({
        annotatorId: annotatorId,
        pairs: pairs,
        annotations: annotations,
        fileName: pairsFile.name,
      });

      if (warning) {
        setStatus(warning, 7000);
      }
    } catch (error) {
      showSetup(error && error.message ? error.message : "Could not load the CSV files.");
    } finally {
      elements.startButton.disabled = false;
      elements.startButton.textContent = "Start annotation";
    }
  }

  function handleExport() {
    if (!state.dataset) {
      return;
    }
    const rows = buildExportRows(
      state.dataset.pairs,
      state.annotations,
      state.annotatorId
    );
    const csv = toCSV(EXPORT_COLUMNS, rows);
    const safeId =
      state.annotatorId.replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^_+|_+$/g, "") ||
      "annotator";
    const date = new Date().toISOString().slice(0, 10);
    const filename = "annotations_" + safeId + "_" + date + ".csv";

    if (
      typeof global.URL === "undefined" ||
      typeof global.URL.createObjectURL !== "function"
    ) {
      setStatus("This browser cannot create a CSV download link.", 5000);
      return;
    }

    const blob = new global.Blob([csv], { type: "text/csv;charset=utf-8" });
    const url = global.URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = filename;
    document.body.append(link);
    link.click();
    link.remove();
    global.setTimeout(() => global.URL.revokeObjectURL(url), 1500);

    setStatus(
      "Exported " +
        rows.length +
        " pairs (" +
        completionCount() +
        " complete).",
      4000
    );
  }

  function handleReset() {
    const confirmed =
      typeof global.confirm !== "function" ||
      global.confirm(
        "Clear this session and all locally stored annotations? Export first if you need a copy."
      );
    if (!confirmed) {
      return;
    }

    clearStoredSession();
    state.dataset = null;
    state.annotatorId = "";
    state.currentIndex = 0;
    state.annotations = {};

    const elements = state.elements;
    elements.pairsFile.value = "";
    elements.resumeFile.value = "";
    elements.annotatorId.value = "";
    showSetup("Session cleared.", "ok");
  }

  function initApp() {
    if (state.initialized || typeof document === "undefined") {
      return;
    }

    const elements = {
      setupView: document.getElementById("setup-view"),
      setupForm: document.getElementById("setup-form"),
      setupMessage: document.getElementById("setup-message"),
      annotatorId: document.getElementById("annotator-id"),
      pairsFile: document.getElementById("pairs-file"),
      resumeFile: document.getElementById("resume-file"),
      startButton: document.getElementById("start-button"),
      annotationView: document.getElementById("annotation-view"),
      pageProgress: document.getElementById("page-progress"),
      completionProgress: document.getElementById("completion-progress"),
      completionBar: document.getElementById("completion-bar"),
      exportButton: document.getElementById("export-button"),
      resetButton: document.getElementById("reset-button"),
      repository: document.getElementById("repository"),
      issueTitle: document.getElementById("issue-title"),
      requirementA: document.getElementById("requirement-a"),
      requirementB: document.getElementById("requirement-b"),
      ratingsA: document.getElementById("ratings-a"),
      ratingsB: document.getElementById("ratings-b"),
      prevButton: document.getElementById("prev-button"),
      nextButton: document.getElementById("next-button"),
      saveStatus: document.getElementById("save-status"),
    };

    if (Object.values(elements).some((element) => !element)) {
      return;
    }

    state.elements = elements;
    state.initialized = true;
    buildRatings();

    elements.setupForm.addEventListener("submit", handleSetupSubmit);
    elements.prevButton.addEventListener("click", handlePrevious);
    elements.nextButton.addEventListener("click", handleNext);
    elements.exportButton.addEventListener("click", handleExport);
    elements.resetButton.addEventListener("click", handleReset);

    if (!restoreSession()) {
      showSetup();
    }
  }

  const api = {
    parseCSV: parseCSV,
    toCSV: toCSV,
    parsePairsCSV: parsePairsCSV,
    parseResumeCSV: parseResumeCSV,
    buildExportRows: buildExportRows,
    datasetFingerprint: datasetFingerprint,
    isPairComplete: isPairComplete,
    startSession: startSession,
    restoreSession: restoreSession,
    initApp: initApp,
    EXPORT_COLUMNS: EXPORT_COLUMNS,
    INPUT_COLUMNS: INPUT_COLUMNS,
    RATING_COLUMNS: RATING_COLUMNS,
  };

  global.ReqEval = api;
  if (typeof module !== "undefined" && module.exports) {
    module.exports = api;
  }

  if (typeof document !== "undefined") {
    if (document.getElementById("setup-view")) {
      initApp();
    } else {
      document.addEventListener("DOMContentLoaded", initApp, { once: true });
    }
  }
})(typeof window !== "undefined" ? window : globalThis);
