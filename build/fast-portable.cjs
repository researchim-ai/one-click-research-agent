// electron-builder 26 does not expose a custom script option for portable targets.
// Change only its portable template, and fail if a builder upgrade changes it.
require('app-builder-lib')
const { NsisTarget } = require('app-builder-lib/out/targets/nsis/NsisTarget')

const original = NsisTarget.prototype.computeFinalScript
const destination = String.raw`  StrCpy $INSTDIR "$PLUGINSDIR\app"
  !ifdef UNPACK_DIR_NAME
    StrCpy $INSTDIR "$TEMP\#{UNPACK_DIR_NAME}"
  !endif

  RMDir /r $INSTDIR
  SetOutPath $INSTDIR`.replaceAll('#{', '${')
const cachedDestination = String.raw`  !ifndef UNPACK_DIR_NAME
    !error "Fast portable requires electron-builder's unique per-build directory name"
  !endif
  StrCpy $INSTDIR "$LOCALAPPDATA\OneClickResearchAgent\portable\#{UNPACK_DIR_NAME}"
  ; Only one launcher may validate or extract this build at a time.
  System::Call 'kernel32::CreateMutex(p0, i0, t"OneClickResearchAgent-#{UNPACK_DIR_NAME}") p.r4'
  StrCmp $4 0 cache_failed
  System::Call 'kernel32::WaitForSingleObject(p r4, i 120000) i.r5'
  StrCmp $5 0 cache_check
  StrCmp $5 128 cache_check cache_failed
  cache_check:
  IfFileExists "$INSTDIR\.ready" 0 cache_extract
  IfFileExists "$INSTDIR\#{APP_EXECUTABLE_FILENAME}" 0 cache_extract
  IfFileExists "$INSTDIR\resources\app.asar" 0 cache_extract
  IfFileExists "$INSTDIR\resources\app.asar.unpacked\dist-electron\agent-worker.js" cache_ready
  cache_extract:
  IfFileExists "$INSTDIR\*.*" 0 cache_create
  ClearErrors
  RMDir /r $INSTDIR
  IfErrors cache_failed
  cache_create:
  ClearErrors
  SetOutPath $INSTDIR
  IfErrors cache_failed`.replaceAll('#{', '${')
const validated = String.raw`  IfFileExists "$INSTDIR\#{APP_EXECUTABLE_FILENAME}" 0 cache_failed
  IfFileExists "$INSTDIR\resources\app.asar" 0 cache_failed
  IfFileExists "$INSTDIR\resources\app.asar.unpacked\dist-electron\agent-worker.js" 0 cache_failed
  ClearErrors
  FileOpen $6 "$INSTDIR\.ready" w
  IfErrors cache_failed
  FileClose $6
  cache_ready:
  System::Call 'kernel32::ReleaseMutex(p r4)'
  System::Call 'kernel32::CloseHandle(p r4)'
  SetOutPath $INSTDIR
`.replaceAll('#{', '${')
const teardown = '  SetOutPath $EXEDIR\n\tRMDir /r $INSTDIR'

function replaceOnce(script, anchor, replacement) {
  if (!script.includes(anchor) || script.indexOf(anchor) !== script.lastIndexOf(anchor)) {
    throw new Error('electron-builder portable template changed. Review the fast portable cache before packaging.')
  }
  return script.replace(anchor, () => replacement)
}

NsisTarget.prototype.computeFinalScript = function (script, ...args) {
  if (this.isPortable) {
    script = replaceOnce(script.replace(/\r\n/g, '\n'), destination, cachedDestination)
    const launch = '  System::Call \'Kernel32::SetEnvironmentVariable(t, t)i ("PORTABLE_EXECUTABLE_DIR", "$EXEDIR").r0\''
    script = replaceOnce(script, launch, validated + launch)
    script = replaceOnce(script, teardown, `  Goto cache_done
  cache_failed:
  MessageBox MB_OK|MB_ICONSTOP "Could not prepare the portable app in $INSTDIR." /SD IDOK
  SetErrorLevel 1
  cache_done:
  SetOutPath $EXEDIR`)
  }
  return original.call(this, script, ...args)
}
