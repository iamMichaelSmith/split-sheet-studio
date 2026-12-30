(function () {
  const MAX_BYTES = 5 * 1024 * 1024;

  function readFileAsDataUrl(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result || ""));
      reader.onerror = () => reject(new Error("Could not read that file."));
      reader.readAsDataURL(file);
    });
  }

  function bindManageForm() {
    const form = document.getElementById("licenseAttachmentForm");
    if (!form) return;
    const fileInput = document.getElementById("licenseFileInput");
    const dataUrlInput = document.getElementById("licenseDataUrl");
    const filenameInput = document.getElementById("licenseFilename");

    form.addEventListener("submit", async (event) => {
      if (form.dataset.ready === "1") return;
      event.preventDefault();
      const file = fileInput && fileInput.files && fileInput.files[0];
      if (file) {
        if (file.size > MAX_BYTES) {
          window.alert("License file must be 5MB or smaller.");
          return;
        }
        try {
          dataUrlInput.value = await readFileAsDataUrl(file);
          filenameInput.value = file.name || "license.pdf";
        } catch (error) {
          window.alert(error.message || "Could not prepare the license file.");
          return;
        }
      } else {
        dataUrlInput.value = "";
        filenameInput.value = "";
        if (fileInput && fileInput.required) {
          window.alert("Attach the original license document.");
          return;
        }
      }
      form.dataset.ready = "1";
      if (typeof form.requestSubmit === "function") form.requestSubmit();
      else form.submit();
    });
  }

  function producerShareTotals(form) {
    const cards = Array.from(form.querySelectorAll(".contributor-card"));
    let publisher = 0;
    let master = 0;
    let writer = 0;
    let producerCount = 0;
    for (const card of cards) {
      const role = String((card.querySelector('[name="role"]') || {}).value || "").toLowerCase();
      const isProducer = role.includes("producer") || role.includes("beatmaker") || role.includes("beat maker");
      if (!isProducer) continue;
      producerCount += 1;
      publisher += Number((card.querySelector('[name="publisherShare"]') || {}).value || 0);
      master += Number((card.querySelector('[name="masterShare"]') || {}).value || 0);
      writer += Number((card.querySelector('[name="writerShare"]') || {}).value || 0);
    }
    return { publisher, master, writer, producerCount };
  }

  function advisoryFlagsFor(prefix, form) {
    const enabled = form.querySelector(`[data-license-enable="${prefix}"]`);
    if (!enabled || !enabled.checked) return [];
    const scope = String((form.querySelector('[name="rightsScope"]') || {}).value || "composition");
    const includesMaster = scope === "master" || scope === "composition-and-master";
    const totals = producerShareTotals(form);
    const publishing = form.querySelector(prefix === "beat" ? '[name="licenseBeatPublishingAllocation"]' : '[name="licenseProducerPublishingAllocation"]');
    const master = form.querySelector(prefix === "beat" ? '[name="licenseBeatMasterParticipation"]' : '[name="licenseProducerMasterParticipation"]');
    const samples = form.querySelector(prefix === "beat" ? '[name="licenseBeatSampleRestrictions"]' : '[name="licenseProducerSampleRestrictions"]');
    const label = prefix === "beat" ? "Beat license" : "Producer agreement";
    const flags = [];
    const pubVal = publishing && publishing.value !== "" ? Number(publishing.value) : null;
    const masterVal = master && master.value !== "" ? Number(master.value) : null;
    if (pubVal != null && Number.isFinite(pubVal) && totals.producerCount && Math.abs(pubVal - totals.publisher) > 0.51) {
      flags.push(`${label} publishing allocation is ${pubVal}% but producer publisher shares total ${totals.publisher}%.`);
    }
    if (includesMaster && masterVal != null && Number.isFinite(masterVal) && totals.producerCount && Math.abs(masterVal - totals.master) > 0.51) {
      flags.push(`${label} master participation is ${masterVal}% but producer master shares total ${totals.master}%.`);
    }
    if (samples && String(samples.value || "").trim()) {
      flags.push(`${label} records sample restrictions — confirm clearance before release.`);
    }
    return flags;
  }

  function refreshCreateFlags(form) {
    const panel = document.getElementById("licenseCreateFlags");
    const list = document.getElementById("licenseCreateFlagList");
    if (!panel || !list) return;
    const flags = [...advisoryFlagsFor("beat", form), ...advisoryFlagsFor("producer", form)];
    list.innerHTML = "";
    if (!flags.length) {
      panel.hidden = true;
      return;
    }
    panel.hidden = false;
    for (const message of flags) {
      const li = document.createElement("li");
      li.className = "license-conflict-item severity-advisory";
      li.innerHTML = `<span class="pill">Review</span><span></span>`;
      li.querySelector("span:last-child").textContent = message;
      list.appendChild(li);
    }
  }

  function bindCreatePanel() {
    const form = document.getElementById("splitForm");
    const panel = document.getElementById("licenseCreatePanel");
    if (!form || !panel) return;

    panel.querySelectorAll("[data-license-enable]").forEach((checkbox) => {
      const key = checkbox.getAttribute("data-license-enable");
      const fields = panel.querySelector(`[data-license-fields="${key}"]`);
      const sync = () => {
        if (fields) fields.hidden = !checkbox.checked;
        refreshCreateFlags(form);
      };
      checkbox.addEventListener("change", sync);
      sync();
    });

    form.addEventListener("input", () => refreshCreateFlags(form));
    form.addEventListener("change", () => refreshCreateFlags(form));
    refreshCreateFlags(form);

    form.addEventListener("submit", async (event) => {
      if (form.dataset.licenseReady === "1") return;
      const fileInputs = Array.from(panel.querySelectorAll("[data-license-file]"));
      for (const input of fileInputs) {
        const key = input.getAttribute("data-license-file");
        const enabled = panel.querySelector(`[data-license-enable="${key}"]`);
        if (!enabled || !enabled.checked) continue;
        const file = input.files && input.files[0];
        const hasPrior = Boolean(input.parentElement && /Prior file on revision source/i.test(input.parentElement.textContent || ""));
        if (!file && !hasPrior) {
          event.preventDefault();
          window.alert(key === "beat"
            ? "Attach the original beat license file, or uncheck that attachment."
            : "Attach the original producer agreement file, or uncheck that attachment.");
          return;
        }
      }

      const hasNewFile = fileInputs.some((input) => {
        const key = input.getAttribute("data-license-file");
        const enabled = panel.querySelector(`[data-license-enable="${key}"]`);
        return enabled && enabled.checked && input.files && input.files[0];
      });
      if (!hasNewFile) {
        form.dataset.licenseReady = "1";
        return;
      }

      event.preventDefault();
      try {
        for (const input of fileInputs) {
          const key = input.getAttribute("data-license-file");
          const enabled = panel.querySelector(`[data-license-enable="${key}"]`);
          const dataUrl = form.querySelector(key === "beat" ? '[name="licenseBeatDataUrl"]' : '[name="licenseProducerDataUrl"]');
          const filename = form.querySelector(key === "beat" ? '[name="licenseBeatFilename"]' : '[name="licenseProducerFilename"]');
          if (!enabled || !enabled.checked) {
            if (dataUrl) dataUrl.value = "";
            if (filename) filename.value = "";
            continue;
          }
          const file = input.files && input.files[0];
          if (!file) {
            if (dataUrl) dataUrl.value = "";
            if (filename) filename.value = "";
            continue;
          }
          if (file.size > MAX_BYTES) {
            window.alert("License file must be 5MB or smaller.");
            return;
          }
          dataUrl.value = await readFileAsDataUrl(file);
          filename.value = file.name || "license.pdf";
        }
      } catch (error) {
        window.alert(error.message || "Could not prepare the license file.");
        return;
      }
      form.dataset.licenseReady = "1";
      if (typeof form.requestSubmit === "function") form.requestSubmit();
      else form.submit();
    });
  }

  bindManageForm();
  bindCreatePanel();
})();
