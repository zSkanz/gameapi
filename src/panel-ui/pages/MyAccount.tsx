import { useAuth } from '../auth';
import { CopyButton, PageHeader, RoleBadge, SettingsSection } from '../ui';
import { PasswordChangeForm } from './ChangePassword';

export function MyAccount() {
  const { session } = useAuth();

  return (
    <div className="page page-narrow">
      <PageHeader title="My account" sub="Your sign-in details." />

      <div className="settings">
        <SettingsSection title="Profile" about="An owner changes these on the Accounts page.">
          <div className="card">
            <dl className="card-body kv">
              <dt>E-mail</dt>
              <dd>{session?.username}</dd>
              <dt>Role</dt>
              <dd>{session ? <RoleBadge role={session.role} /> : null}</dd>
              <dt>User ID</dt>
              <dd className="meta-id">
                <span className="mono">{session?.userId}</span>
                <CopyButton value={session?.userId ?? ''} label="Copy user ID" iconOnly />
              </dd>
            </dl>
          </div>
        </SettingsSection>

        <SettingsSection title="Password" about="Use at least 12 characters, and one you do not use anywhere else.">
          <div className="card">
            <div className="card-body">
              <PasswordChangeForm />
            </div>
          </div>
        </SettingsSection>
      </div>
    </div>
  );
}
