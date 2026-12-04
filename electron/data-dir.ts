import os from 'os'
import path from 'path'

/** Isolate CLI/evaluation state without changing HOME or the desktop user's data. */
export function appDataRoot(): string {
  return process.env.OCA_DATA_DIR
    ? path.resolve(process.env.OCA_DATA_DIR)
    : path.join(os.homedir(), '.one-click-agent')
}
