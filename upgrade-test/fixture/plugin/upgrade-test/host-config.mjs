// How a host adds the plugin to its Payload config. The same call works for both versions
// of the fixture; a plugin whose options changed looks at `installed.version` here.
import { notesPlugin } from '@xtr-dev/upgrade-test-fixture'

export default () => ({ plugins: [notesPlugin()] })
