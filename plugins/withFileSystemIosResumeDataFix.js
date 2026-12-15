/**
 * Expo config plugin: hand iOS download resume data to JS when the connection drops.
 *
 * THE BUG (reproduced 2026-12-14 on an iPhone 14 Pro, using a Mac relay that cut
 * the socket at 12 MB of a 41 MB video): the retry went out with no Range header
 * and downloaded the whole file again from byte 0. Every Wi-Fi blip on a big
 * video threw away everything already downloaded.
 *   - NSURLSession DOES keep resume data. The -1005 "network connection was
 *     lost" error carries NSURLSessionDownloadTaskResumeData (about 14 KB).
 *   - expo-file-system's legacy resumable delegate rejects with only
 *     `error.description`, which prints that data truncated
 *     ("{length = 13860, bytes = 0x62706c69 ... }"). JS cannot rebuild it.
 *   - Android does not have this problem: its resumeData is a plain byte count
 *     that JS can read from the partial file.
 *
 * THE FIX: when the failed task has resume data, append it to the rejection
 * message as "[resumeData=<base64>]". MediaService parses the marker, removes it
 * from the message, and saves it as the paused-download snapshot. The next retry
 * then resumes with `downloadTask(withResumeData:)`, which sends Range + If-Range.
 *
 * WHY PATCH node_modules: the module is compiled straight from node_modules.
 * The patch is idempotent. `npm install` restores the original file, and the
 * package.json postinstall runs this script again. An unpatched build simply
 * restarts from 0 as before, because JS only acts when the marker is present.
 */
const { withDangerousMod } = require('@expo/config-plugins');
const fs = require('fs');
const path = require('path');

const CANDIDATES = [
  path.join('node_modules', 'expo', 'node_modules', 'expo-file-system', 'ios', 'Legacy',
    'EXSessionTasks', 'EXSessionResumableDownloadTaskDelegate.m'),
  path.join('node_modules', 'expo-file-system', 'ios', 'Legacy',
    'EXSessionTasks', 'EXSessionResumableDownloadTaskDelegate.m'),
];

const PATCH_MARKER = 'patched by plugins/withFileSystemIosResumeDataFix.js';

const ANCHOR = `      self.reject(@"ERR_FILESYSTEM_CANNOT_DOWNLOAD",
                  [NSString stringWithFormat:@"Unable to download file: %@", error.description],
                  error);`;

const REPLACEMENT = `      // ${PATCH_MARKER}: pass NSURLSession resume data to JS.
      NSData *resumeData = error.userInfo[NSURLSessionDownloadTaskResumeData];
      NSString *message = [NSString stringWithFormat:@"Unable to download file: %@", error.localizedDescription];
      if ([resumeData isKindOfClass:[NSData class]] && resumeData.length > 0) {
        message = [message stringByAppendingFormat:@" [resumeData=%@]", [resumeData base64EncodedStringWithOptions:0]];
      }
      self.reject(@"ERR_FILESYSTEM_CANNOT_DOWNLOAD", message, error);`;

function patchFileSystemResumeData(projectRoot) {
  let patchedAny = false;
  for (const rel of CANDIDATES) {
    const target = path.join(projectRoot, rel);
    if (!fs.existsSync(target)) continue;
    const original = fs.readFileSync(target, 'utf8');
    if (original.includes(PATCH_MARKER)) continue;
    if (!original.includes(ANCHOR)) {
      console.warn(`[withFileSystemIosResumeDataFix] anchor not found in ${rel}. expo-file-system `
        + 'changed; check the iOS resumable download delegate before shipping.');
      continue;
    }
    fs.writeFileSync(target, original.replace(ANCHOR, REPLACEMENT));
    console.log(`[withFileSystemIosResumeDataFix] patched ${rel}`);
    patchedAny = true;
  }
  return patchedAny;
}

const withFileSystemIosResumeDataFix = (config) => withDangerousMod(config, [
  'ios',
  (cfg) => {
    patchFileSystemResumeData(cfg.modRequest.projectRoot);
    return cfg;
  },
]);

module.exports = withFileSystemIosResumeDataFix;
module.exports.patchFileSystemResumeData = patchFileSystemResumeData;

// Re-apply after `npm install` without a prebuild:
//   node plugins/withFileSystemIosResumeDataFix.js
if (require.main === module) {
  patchFileSystemResumeData(path.join(__dirname, '..'));
}
