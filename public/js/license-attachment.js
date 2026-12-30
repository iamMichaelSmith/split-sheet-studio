(function () {
  const form = document.getElementById("licenseAttachmentForm");
  if (!form) return;

  const fileInput = document.getElementById("licenseFileInput");
  const dataUrlInput = document.getElementById("licenseDataUrl");
  const filenameInput = document.getElementById("licenseFilename");
  const maxBytes = 5 * 1024 * 1024;

  function readFileAsDataUrl(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result || ""));
      reader.onerror = () => reject(new Error("Could not read that file."));
      reader.readAsDataURL(file);
    });
  }

  form.addEventListener("submit", async (event) => {
    if (form.dataset.ready === "1") return;
    event.preventDefault();

    const file = fileInput && fileInput.files && fileInput.files[0];
    if (file) {
      if (file.size > maxBytes) {
        window.alert("License file must be 5MB or smaller.");
        return;
      }
      try {
        const dataUrl = await readFileAsDataUrl(file);
        dataUrlInput.value = dataUrl;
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
})();
