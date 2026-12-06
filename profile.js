(function () {
  // Hiscore widget. The SWF's own submit popup asks for a name when a score
  // is posted.
  const HISCORE_HOST = window.WD1_HISCORE_HOST || location.origin + "/";
  const BOARD_LIMIT = 10;

  const list = document.getElementById("hiscores-list");
  const msg = document.getElementById("hiscores-msg");
  const btnRefresh = document.getElementById("btn-hiscores-refresh");
  const more = document.getElementById("hiscores-more");

  function renderBoard(rows) {
    list.replaceChildren();
    if (!rows) return;
    if (rows.length === 0) {
      msg.textContent = "No scores yet. Be the first!";
      msg.hidden = false;
      return;
    }
    msg.hidden = true;
    rows.forEach(function (r) {
      const li = document.createElement("li");
      const name = document.createElement("span");
      name.className = "name";
      name.textContent = r.name;
      if (r.created) name.title = new Date(r.created * 1000).toLocaleDateString();
      const score = document.createElement("span");
      score.className = "score";
      score.textContent = Number(r.score).toLocaleString();
      li.append(name, score);
      list.appendChild(li);
    });
  }

  function fetchBoard() {
    msg.textContent = "Loading…";
    msg.hidden = false;
    btnRefresh.disabled = true;
    fetch(HISCORE_HOST + "api/highscores?limit=" + BOARD_LIMIT, { cache: "no-store" })
      .then(function (res) {
        if (!res.ok) throw new Error("HTTP " + res.status);
        return res.json();
      })
      .then(function (rows) {
        renderBoard(Array.isArray(rows) ? rows : []);
      })
      .catch(function () {
        renderBoard(null);
        msg.textContent = "Hiscores are unavailable right now.";
        msg.hidden = false;
      })
      .finally(function () { btnRefresh.disabled = false; });
  }

  more.href = HISCORE_HOST + "highscores";
  btnRefresh.addEventListener("click", fetchBoard);
  // Pick up new entries when the player returns from the submit popup.
  document.addEventListener("visibilitychange", function () {
    if (document.visibilityState === "visible") fetchBoard();
  });

  fetchBoard();
})();
