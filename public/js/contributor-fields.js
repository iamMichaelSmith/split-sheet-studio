(function (root) {
  const PRO_KNOWN = new Set(["None", "ASCAP", "BMI", "SESAC", "GMR"]);

  function field(rootNode, name) {
    return rootNode.querySelector(`[name="${name}"]`);
  }

  function valueOf(rootNode, name) {
    return String(field(rootNode, name)?.value || "").trim();
  }

  function setValue(rootNode, name, value) {
    const node = field(rootNode, name);
    if (node) node.value = value == null ? "" : String(value);
  }

  function inferProMode(pro) {
    const text = String(pro || "").trim();
    if (!text) return "";
    if (/^(none|n\/a|na|not registered|no pro|unaffiliated)$/i.test(text)) return "None";
    if (PRO_KNOWN.has(text)) return text;
    return "Other";
  }

  function inferIpiMode(ipi) {
    const text = String(ipi || "").trim();
    if (!text) return "";
    if (/^(pending|n\/a|na|none|tbd)$/i.test(text)) return "Pending";
    return "Entered";
  }

  function inferPublisherMode(publisherName) {
    const text = String(publisherName || "").trim();
    if (!text) return "";
    if (/^(self[-\s]?published|self)$/i.test(text)) return "Self-published";
    if (/^(no publisher|none|n\/a|na)$/i.test(text)) return "No publisher";
    return "Named";
  }

  function show(node, visible) {
    if (!node) return;
    node.hidden = !visible;
    node.style.display = visible ? "" : "none";
  }

  function sync(rootNode) {
    if (!rootNode) return;
    const proMode = valueOf(rootNode, "proMode") || inferProMode(valueOf(rootNode, "pro"));
    const ipiMode = valueOf(rootNode, "ipiMode") || inferIpiMode(valueOf(rootNode, "ipi"));
    const publisherMode = valueOf(rootNode, "publisherMode") || inferPublisherMode(valueOf(rootNode, "publisherName"));

    if (field(rootNode, "proMode") && !field(rootNode, "proMode").value && proMode) {
      setValue(rootNode, "proMode", proMode);
    }
    if (field(rootNode, "ipiMode") && !field(rootNode, "ipiMode").value && ipiMode) {
      setValue(rootNode, "ipiMode", ipiMode);
    }
    if (field(rootNode, "publisherMode") && !field(rootNode, "publisherMode").value && publisherMode) {
      setValue(rootNode, "publisherMode", publisherMode);
    }

    const nextProMode = valueOf(rootNode, "proMode");
    const nextIpiMode = valueOf(rootNode, "ipiMode");
    const nextPublisherMode = valueOf(rootNode, "publisherMode");

    const proOtherWrap = rootNode.querySelector("[data-choice-extra='proOther']");
    const ipiWrap = rootNode.querySelector("[data-choice-extra='ipi']");
    const publisherWrap = rootNode.querySelector("[data-choice-extra='publisherName']");
    const publisherIpiWrap = rootNode.querySelector("[data-choice-extra='publisherIpi']");

    show(proOtherWrap, nextProMode === "Other");
    show(ipiWrap, nextIpiMode === "Entered");
    show(publisherWrap, nextPublisherMode === "Named");
    show(publisherIpiWrap, nextPublisherMode === "Named" || nextPublisherMode === "");

    const proOther = field(rootNode, "proOther");
    const ipiInput = field(rootNode, "ipi");
    const publisherName = field(rootNode, "publisherName");
    const publisherIpi = field(rootNode, "publisherIpi");

    if (proOther) proOther.required = nextProMode === "Other";
    if (ipiInput) ipiInput.required = nextIpiMode === "Entered";
    if (publisherName) publisherName.required = nextPublisherMode === "Named";

    if (nextProMode === "Other") {
      setValue(rootNode, "pro", valueOf(rootNode, "proOther"));
    } else if (nextProMode) {
      setValue(rootNode, "pro", nextProMode);
      if (proOther) proOther.value = "";
    }

    if (nextIpiMode === "Pending") {
      setValue(rootNode, "ipi", "Pending");
    }

    if (nextPublisherMode === "Self-published") {
      setValue(rootNode, "publisherName", "Self-published");
      if (publisherIpi && !valueOf(rootNode, "publisherIpi")) setValue(rootNode, "publisherIpi", "N/A");
    } else if (nextPublisherMode === "No publisher") {
      setValue(rootNode, "publisherName", "No publisher");
      if (publisherIpi && !valueOf(rootNode, "publisherIpi")) setValue(rootNode, "publisherIpi", "N/A");
    }
  }

  function hydrate(rootNode, values) {
    if (!rootNode) return;
    const source = values || {};
    if (source.pro != null) setValue(rootNode, "pro", source.pro);
    if (source.ipi != null) setValue(rootNode, "ipi", source.ipi);
    if (source.publisherName != null) setValue(rootNode, "publisherName", source.publisherName);
    if (source.publisherIpi != null) setValue(rootNode, "publisherIpi", source.publisherIpi);

    const required = Boolean(rootNode.querySelector("select[name='proMode'][required], select[name='ipiMode'][required], select[name='publisherMode'][required]"));
    const proMode = source.proMode || inferProMode(source.pro != null ? source.pro : valueOf(rootNode, "pro"));
    const ipiMode = source.ipiMode || inferIpiMode(source.ipi != null ? source.ipi : valueOf(rootNode, "ipi"))
      || (required ? "Pending" : "");
    const publisherMode = source.publisherMode || inferPublisherMode(source.publisherName != null ? source.publisherName : valueOf(rootNode, "publisherName"))
      || (required ? "Self-published" : "");
    if (proMode) setValue(rootNode, "proMode", proMode);
    if (ipiMode) setValue(rootNode, "ipiMode", ipiMode);
    if (publisherMode) setValue(rootNode, "publisherMode", publisherMode);
    if (proMode === "Other") setValue(rootNode, "proOther", source.proOther || source.pro || valueOf(rootNode, "pro"));
    sync(rootNode);
  }

  function bind(rootNode) {
    if (!rootNode || rootNode.dataset.contributorFieldsBound === "1") return;
    rootNode.dataset.contributorFieldsBound = "1";
    rootNode.addEventListener("change", (event) => {
      if (event.target && event.target.matches("[name='proMode'],[name='ipiMode'],[name='publisherMode'],[name='proOther'],[name='ipi'],[name='publisherName'],[name='publisherIpi']")) {
        sync(rootNode);
      }
    });
    rootNode.addEventListener("input", (event) => {
      if (event.target && event.target.matches("[name='proOther'],[name='ipi'],[name='publisherName'],[name='publisherIpi']")) {
        sync(rootNode);
      }
    });
    hydrate(rootNode);
  }

  function bindAll(selector) {
    document.querySelectorAll(selector || "[data-contributor-fields]").forEach(bind);
  }

  function syncAll(selector) {
    document.querySelectorAll(selector || "[data-contributor-fields]").forEach(sync);
  }

  root.ContributorFields = {
    bind,
    bindAll,
    hydrate,
    inferIpiMode,
    inferProMode,
    inferPublisherMode,
    sync,
    syncAll
  };
})(window);
