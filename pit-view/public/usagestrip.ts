// public/usagestrip.ts
// the entry every page loads for the usage strip (section 18 of DESIGN.md), apart from the page's own script, so the strip is the same on every page
import { mountUsageStrip } from './usage.ts'

mountUsageStrip(document)
