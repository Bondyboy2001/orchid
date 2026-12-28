const readline = require('node:readline')
let temml = null
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity })
rl.on('line', (line) => {
  if (!line) return
  const {library, formulas} = JSON.parse(line)
  if (library && !temml) {
    temml = require('node:vm').runInNewContext(library + '\n;temml')
  }
  const errors = []
  for (const [idx, tex, displayMode] of formulas) {
    try {
      const result = temml.renderToString(tex, { displayMode, throwOnError: true, trust: false })
      if (result.includes('temml-error')) errors.push([idx, 'render error'])
    } catch (error) {
      errors.push([idx, error.message.slice(0, 160)])
    }
  }
  process.stdout.write(JSON.stringify({errors}) + '\n')
})
