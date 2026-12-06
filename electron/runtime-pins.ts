// Official sources verified 2026-12-06. Update pins deliberately and rerun native-search CI.
export const PYTHON_VERSION = "3.12.16"
export const UV_VERSION = "0.13.13"
export const UV_ASSETS = {
  "x86_64-unknown-linux-gnu": {
    "name": "uv-x86_64-unknown-linux-gnu.tar.gz",
    "sha256": "f5721ccf97321af0b405ca7d615a830a332848e3dfb293bcd93e95c829ab37a9"
  },
  "aarch64-unknown-linux-gnu": {
    "name": "uv-aarch64-unknown-linux-gnu.tar.gz",
    "sha256": "0fde2c32458c8679c6abfd391a99a3c313527d777859ac2331aa9882bff0aa9e"
  },
  "x86_64-apple-darwin": {
    "name": "uv-x86_64-apple-darwin.tar.gz",
    "sha256": "3d03adbdd9f943190a6cc21042396d084f5389a2f2fdeea947616ed8f39d90f5"
  },
  "aarch64-apple-darwin": {
    "name": "uv-aarch64-apple-darwin.tar.gz",
    "sha256": "9e859ab62a9ad9a37ad8f33bb6982fd1529f1d6cd166355b77eb30fec703a5e5"
  },
  "x86_64-pc-windows-msvc": {
    "name": "uv-x86_64-pc-windows-msvc.zip",
    "sha256": "b656d0fee47bfac6d2656743c74131b248aaadcfa7359fa0b0c05b07d8ed576a"
  },
  "aarch64-pc-windows-msvc": {
    "name": "uv-aarch64-pc-windows-msvc.zip",
    "sha256": "c01879cbb34ff21add63abe9a3ff44ce164eebf630b559b9a0fc3776604a86b9"
  }
} as const
export const SEARXNG_SOURCE = {
  "commit": "8db8dcca1d56edcc537a5094384b6d32fa264ae4",
  "url": "https://codeload.github.com/searxng/searxng/zip/8db8dcca1d56edcc537a5094384b6d32fa264ae4",
  "sha256": "eba7f3ae9e1bd49f6b1ca4a63f23f57e399ea6d50178f80e1b4acce46dc7ccd1",
  "bytes": 7641572
} as const
