// Checks lib/writer/compose-html.ts against the shapes Outlook builds a draft in.
// Run: npx -y tsx scripts/check-compose-replace.ts
import { replaceOwnPart } from "../src/lib/writer/compose-html";

const PIECE = "<p>NEW</p>";
let failed = 0;
function check(name: string, html: string, keep: string[], gone: string[]) {
  const out = replaceOwnPart(html, PIECE).html;
  const bad = [
    ...keep.filter((k) => !out.includes(k)).map((k) => `lost "${k}"`),
    ...gone.filter((g) => out.includes(g)).map((g) => `kept "${g}"`),
    ...(out.includes(PIECE) ? [] : ["piece missing"]),
  ];
  const opens = (out.match(/<div\b/gi) || []).length;
  const closes = (out.match(/<\/div>/gi) || []).length;
  if (opens !== closes) bad.push(`divs unbalanced ${opens}/${closes}`);
  if (bad.length) failed++;
  console.log(`${bad.length ? "FAIL" : "ok  "} ${name}${bad.length ? ": " + bad.join("; ") : ""}`);
}

check(
  "classic reply: Word body, auto signature, quoted header",
  `<html><body lang=EN-US><div class=WordSection1><p class=MsoNormal>old draft line one<o:p></o:p></p><p class=MsoNormal>old line two</p><p class=MsoNormal><a name="_MailAutoSig">Zak Balmuth</a></p><p>Recordati</p><div><div style='border:none;border-top:solid #E1E1E1 1.0pt;padding:3.0pt 0in 0in 0in'><p><b>From:</b> Kim</p></div></div><p>quoted text</p></div></body></html>`,
  ["Zak Balmuth", "Recordati", "From:", "quoted text", "WordSection1"],
  ["old draft line one", "old line two"],
);
check(
  "classic new email, no signature",
  `<html><body><div class=WordSection1><p class=MsoNormal>my rough draft</p><p class=MsoNormal><o:p>&nbsp;</o:p></p></div></body></html>`,
  ["WordSection1", "</body>"],
  ["my rough draft"],
);
check(
  "OWA / new Outlook reply: wrapper div, signature, appendonsend, hr",
  `<html><body><div dir="ltr"><div class="elementToProof" style="font-family:Aptos">rough words</div><div id="Signature"><p>Zak</p></div><div id="appendonsend"></div><hr style="display:inline-block"><div id="divRplyFwdMsg"><b>From:</b> Kim</div><div>quoted</div></div></body></html>`,
  ["<p>Zak</p>", "appendonsend", "From:", "quoted", 'dir="ltr"'],
  ["rough words"],
);
check(
  "new email with the pane's earlier insert and nothing else",
  `<html><body><div style="font-family:Calibri"><p>first version from the pane</p><p>Thanks,<br>Zak</p></div></body></html>`,
  ["</body>"],
  ["first version from the pane"],
);
check(
  "empty new email with signature",
  `<html><body><div><br></div><div id="Signature">Zak Balmuth</div></body></html>`,
  ["Zak Balmuth"],
  [],
);
check(
  "no html wrapper at all",
  `<p>bare draft</p>`,
  [],
  ["bare draft"],
);
if (failed) process.exit(1);
