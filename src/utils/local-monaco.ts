import loader from '@monaco-editor/loader'
import * as monaco from 'monaco-editor'

// The editor is loaded on demand, with all Monaco assets served locally.
loader.config({ monaco })
