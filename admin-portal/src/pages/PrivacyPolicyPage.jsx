export default function PrivacyPolicyPage() {
  return (
    <div style={{ maxWidth: 800, margin: '0 auto', padding: '48px 24px', fontFamily: 'system-ui, sans-serif', color: '#1a1a2e', lineHeight: 1.7 }}>
      <div style={{ marginBottom: 32 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 12, marginBottom: 8 }}>
          <div style={{ width: 36, height: 36, background: '#0B192C', borderRadius: 8, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="white" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M12 22s8-4 8-11V5l-8-3-8 3v6c0 7 8 11 8 11Z"/></svg>
          </div>
          <span style={{ fontWeight: 700, fontSize: 18, letterSpacing: 1 }}>OBSERVANT SECURITY</span>
        </div>
        <h1 style={{ fontSize: 32, fontWeight: 700, margin: '16px 0 4px' }}>Privacy Policy</h1>
        <p style={{ color: '#666', margin: 0 }}>Last updated: 1 November 2026</p>
      </div>

      <section style={{ marginBottom: 32 }}>
        <p>Observant Security Group ("we", "us", or "our") operates the Observant Guard &amp; Patrol mobile application (the "App"). This Privacy Policy explains how we collect, use, disclose, and safeguard your information when you use our App.</p>
        <p>By using the App, you agree to the collection and use of information in accordance with this policy.</p>
      </section>

      <Section title="1. Information We Collect">
        <p><strong>Personal Information:</strong> When you register or use the App, we may collect:</p>
        <ul>
          <li>Full name, email address, and phone number</li>
          <li>SIA licence number and badge number</li>
          <li>Profile photo</li>
          <li>Employment and role information</li>
        </ul>
        <p><strong>Location Data:</strong> The App collects precise GPS location data while you are actively on shift to verify security patrol routes and checkpoint visits. Location is only collected during active shifts.</p>
        <p><strong>Camera &amp; Photos:</strong> The App accesses your camera and photo library to capture patrol checkpoint evidence photos and incident reports.</p>
        <p><strong>NFC Data:</strong> The App reads NFC tags at designated patrol checkpoints to verify physical presence.</p>
        <p><strong>Usage Data:</strong> We collect shift logs, check-call records, patrol session data, and incident reports as part of normal security operations.</p>
        <p><strong>Device Data:</strong> We collect device push notification tokens to send operational alerts.</p>
      </Section>

      <Section title="2. How We Use Your Information">
        <ul>
          <li>To verify security guard attendance and patrol routes</li>
          <li>To provide real-time operational oversight to authorised managers</li>
          <li>To generate shift and patrol reports</li>
          <li>To send push notifications for check calls, anti-idle alerts, and emergency SOS</li>
          <li>To comply with security industry regulations and client contractual obligations</li>
          <li>To investigate incidents and support insurance or legal claims</li>
        </ul>
      </Section>

      <Section title="3. Data Sharing">
        <p>We do not sell your personal data. We may share data with:</p>
        <ul>
          <li><strong>Your employer / security company:</strong> Authorised managers and administrators within your organisation</li>
          <li><strong>Service providers:</strong> Cloud hosting (Render), database (MongoDB Atlas), push notifications (Expo), and analytics providers who process data on our behalf under strict confidentiality agreements</li>
          <li><strong>Legal authorities:</strong> Where required by law, court order, or to protect rights and safety</li>
        </ul>
      </Section>

      <Section title="4. Data Retention">
        <p>Patrol records, shift logs, and incident reports are retained for a minimum of 12 months to meet security industry compliance requirements. Account data is retained for the duration of your employment and deleted within 30 days of account termination upon request.</p>
      </Section>

      <Section title="5. Data Security">
        <p>We implement industry-standard security measures including encrypted data transmission (HTTPS/TLS), JWT-based authentication, and access controls. No method of transmission over the internet is 100% secure, and we cannot guarantee absolute security.</p>
      </Section>

      <Section title="6. Your Rights">
        <p>Depending on your location, you may have the right to:</p>
        <ul>
          <li>Access the personal data we hold about you</li>
          <li>Request correction of inaccurate data</li>
          <li>Request deletion of your data (subject to legal retention requirements)</li>
          <li>Object to or restrict processing of your data</li>
          <li>Data portability</li>
        </ul>
        <p>To exercise these rights, contact us at <a href="mailto:privacy@observantsecurity.co.uk" style={{ color: '#0B192C' }}>privacy@observantsecurity.co.uk</a>.</p>
      </Section>

      <Section title="6a. How to Request Data Deletion">
        <p>To request deletion of your Observant account and associated data:</p>
        <ol style={{ paddingLeft: 20 }}>
          <li>Send an email to <a href="mailto:privacy@observantsecurity.co.uk" style={{ color: '#0B192C' }}>privacy@observantsecurity.co.uk</a> with the subject line <strong>"Data Deletion Request"</strong></li>
          <li>Include your full name, email address, and badge number associated with your account</li>
          <li>We will process your request within 30 days</li>
        </ol>
        <p><strong>What gets deleted:</strong> Your account profile, shift history, patrol records, check call logs, and incident reports.</p>
        <p><strong>What may be retained:</strong> Records required for legal, insurance, or security compliance purposes may be retained for up to 12 months as required by UK security industry regulations.</p>
      </Section>

      <Section title="7. Children's Privacy">
        <p>The App is intended for use by security professionals aged 18 and over. We do not knowingly collect data from individuals under 18.</p>
      </Section>

      <Section title="8. Changes to This Policy">
        <p>We may update this Privacy Policy from time to time. We will notify you of any changes by updating the "Last updated" date. Continued use of the App after changes constitutes acceptance of the revised policy.</p>
      </Section>

      <Section title="9. Contact Us">
        <p>If you have questions about this Privacy Policy, please contact us:</p>
        <ul>
          <li><strong>Email:</strong> <a href="mailto:privacy@observantsecurity.co.uk" style={{ color: '#0B192C' }}>privacy@observantsecurity.co.uk</a></li>
          <li><strong>Website:</strong> <a href="https://observantsecurity.co.uk" style={{ color: '#0B192C' }}>observantsecurity.co.uk</a></li>
        </ul>
      </Section>

      <div style={{ marginTop: 48, paddingTop: 24, borderTop: '1px solid #e5e7eb', color: '#888', fontSize: 13 }}>
        © 2026 Observant Security Group. All rights reserved.
      </div>
    </div>
  );
}

function Section({ title, children }) {
  return (
    <section style={{ marginBottom: 28 }}>
      <h2 style={{ fontSize: 18, fontWeight: 600, marginBottom: 12, color: '#0B192C' }}>{title}</h2>
      {children}
    </section>
  );
}
