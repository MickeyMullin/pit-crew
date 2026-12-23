// test/sheet-world.ts
// an invented statement of work as a spreadsheet downloads one tab of it as CSV, shared by the sheet's tests. Every deliverable, track, and key is made up

// a sheet as a spreadsheet downloads it: CRLF rows, a header with a trailing empty column, quoted cells across lines with commas and doubled quotes, a blank row, and a row with no deliverable
export const sheetCsv = [
  'Deliverable,Track,Source,Week(s),Acceptance Criteria,Status,Evidence,',
  'Invented route planner,A,Kickoff,1,"Plans load in under a second;',
  'every stop has a time window",Complete,"PLN-11 done Oct 2, PLN-12 in review (#45)",',
  '"Invented ""depot"" labels, phase 2",A,Kickoff,2-3,"Labels print, with the yard code",In Progress,"PLN-21 open; see https://github.com/example/orbit/pull/46",',
  'Invented driver handoff,B,Workshop,4,Handoff note sent,No ticket,"Waiting on the vendor.',
  '',
  'Nothing filed yet",',
  ',,,,,,,',
  ',B,Workshop,5,An orphan acceptance line,To Do,PLN-99,',
  'Invented route planner,B,Workshop,6,The same name in the other track,To Do,,',
].join('\r\n') + '\r\n'
