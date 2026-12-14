'use strict';
(function (root) {
  function syncOutcome(results, at, automatic = false) {
    const time = new Date(at).toLocaleTimeString();
    if (results.some(result => result.retryRequired)) return {
      text: `Partially synchronised at ${time}. Some data is still waiting; Companion will retry automatically.`,
      state: 'Sync incomplete', className: 'pill', error: true,
    };
    return {
      text: `${automatic ? 'Automatically synchronised' : 'Completed'} at ${time}. Use /reload in WoW to import the latest data.`,
      state: 'Ready for /reload', className: 'pill ok', error: false,
    };
  }
  if (typeof module !== 'undefined' && module.exports) module.exports = { syncOutcome };
  else root.VirtuousSyncStatus = { syncOutcome };
})(globalThis);
