import fs from 'node:fs';

// Only restore a backup made by this attempt, and never replace an active tree.
// The caller owns cleanup of the staging and previous directories.
export function activateWebDistWithRollback(webRoot: string, activeDir: string, prevDir: string): void {
  let movedOld = false;
  try {
    if (fs.existsSync(activeDir)) {
      fs.renameSync(activeDir, prevDir);
      movedOld = true;
    }
    fs.renameSync(webRoot, activeDir);
  } catch (err) {
    if (movedOld && !fs.existsSync(activeDir) && fs.existsSync(prevDir)) {
      try {
        fs.renameSync(prevDir, activeDir);
      } catch {
        // best effort rollback
      }
    }
    throw err;
  }
}
