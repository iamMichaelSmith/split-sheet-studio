(function () {
  function ready(fn) {
    if (document.readyState === "loading") {
      document.addEventListener("DOMContentLoaded", fn);
      return;
    }
    fn();
  }

  ready(function () {
    var editor = document.getElementById("contributionTimelineEditor");
    if (!editor) return;

    var rows = document.getElementById("contributionTimelineRows");
    var template = document.getElementById("contributionTimelineRowTemplate");
    var addButton = document.getElementById("addContributionTimelineRow");
    if (!rows || !template || !addButton) return;

    function bindRow(row) {
      var remove = row.querySelector(".contribution-timeline-remove");
      if (!remove) return;
      remove.addEventListener("click", function () {
        row.remove();
        if (!rows.children.length) addRow();
      });
    }

    function addRow(values) {
      var node = template.content.firstElementChild.cloneNode(true);
      if (values) {
        var time = node.querySelector('[name="contributionSessionTime"]');
        var contributor = node.querySelector('[name="contributionContributor"]');
        var description = node.querySelector('[name="contributionDescription"]');
        if (time) time.value = values.sessionTime || "";
        if (contributor) contributor.value = values.contributor || "";
        if (description) description.value = values.description || "";
      }
      bindRow(node);
      rows.appendChild(node);
    }

    addButton.addEventListener("click", function () {
      addRow();
    });

    var prefill = [];
    try {
      var raw = editor.getAttribute("data-prefill");
      if (raw) prefill = JSON.parse(raw);
    } catch (error) {
      prefill = [];
    }

    if (Array.isArray(prefill) && prefill.length) {
      prefill.forEach(function (entry) {
        addRow(entry);
      });
    } else {
      addRow();
    }
  });
})();
