export const metadata = { title: "Privacy - Omni" };

// Linked from Omni's Google sign-in screen, which requires a public privacy page.
export default function Privacy() {
  return (
    <main style={{ maxWidth: 680, margin: "0 auto", padding: "40px 16px", lineHeight: 1.6 }}>
      <h1>Privacy</h1>
      <p>Omni is a personal assistant used by its owner only. It is not offered to the public.</p>
      <h2>Gmail access</h2>
      <p>
        When you connect a Gmail account, Omni reads the sender, subject and text of emails from senders you choose,
        moves those emails to Trash, and keeps a short list of what it moved so you can bring any of them back.
        Email bodies are not stored or logged. Omni never sends email from a connected Gmail account.
      </p>
      <p>
        Omni&apos;s use of information received from Google APIs adheres to the Google API Services User Data Policy,
        including the Limited Use requirements. Data is not sold, shared with third parties, or used for advertising.
        Email text may be passed to Anthropic&apos;s Claude API only to write the short summaries shown to you.
      </p>
      <h2>Removing access</h2>
      <p>
        Disconnect at any time from your Google Account under Security, Third-party apps with account access. Omni then
        deletes its stored sign-in for that account.
      </p>
    </main>
  );
}
