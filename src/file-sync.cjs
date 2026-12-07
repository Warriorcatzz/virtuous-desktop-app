'use strict';

// Scheduling stays with main's normal two-minute tick. A partial sync must not
// consume the file fingerprint: the same saved scans still need a later attempt.
async function syncChangedFiles(files, settings, { automatic = false, observedFiles, fileFingerprint, syncFile }) {
  const results = [];
  for (const file of files) {
    const fingerprint = await fileFingerprint(file);
    if (automatic && observedFiles.get(file) === fingerprint) continue;
    let result;
    try { result = await syncFile(file, settings); }
    catch (error) { observedFiles.delete(file); throw error; }
    if (result.retryRequired) observedFiles.delete(file);
    else observedFiles.set(file, fingerprint);
    results.push({ file, ...result });
  }
  return results;
}

module.exports = { syncChangedFiles };
