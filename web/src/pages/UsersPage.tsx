import { useEffect, useMemo, useState } from 'react';
import { ShieldOff } from 'lucide-react';
import {
  EmptyState,
  FormError,
  PageContainer,
  PageHeader,
} from '@/components/common';
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { PhonePageHeader } from '@/components/layout/PhonePageHeader';
import { useAuthStore } from '../stores/auth';
import { UserListTab } from '../components/users/UserListTab';
import { InviteCodesTab } from '../components/users/InviteCodesTab';
import { AuditLogTab } from '../components/users/AuditLogTab';

type Tab = 'users' | 'invites' | 'audit';

interface UsersPageProps {
  /** Rendered inside settings, which supplies the page frame and header. */
  embedded?: boolean;
}

export function UsersPage({ embedded = false }: UsersPageProps) {
  const [tab, setTab] = useState<Tab>('users');
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const currentUser = useAuthStore((s) => s.user);

  const canManageUsers =
    currentUser?.role === 'admin' ||
    !!currentUser?.permissions.includes('manage_users');
  const canManageInvites =
    currentUser?.role === 'admin' ||
    !!currentUser?.permissions.includes('manage_invites');
  const canViewAudit =
    currentUser?.role === 'admin' ||
    !!currentUser?.permissions.includes('view_audit_log');

  const tabs = useMemo(() => {
    const list: Array<{ key: Tab; label: string; visible: boolean }> = [
      { key: 'users', label: '用户列表', visible: canManageUsers },
      { key: 'invites', label: '邀请码', visible: canManageInvites },
      { key: 'audit', label: '审计日志', visible: canViewAudit },
    ];
    return list.filter((item) => item.visible);
  }, [canManageInvites, canManageUsers, canViewAudit]);

  useEffect(() => {
    if (tabs.length === 0) return;
    if (!tabs.some((item) => item.key === tab)) {
      setTab(tabs[0].key);
    }
  }, [tab, tabs]);

  if (tabs.length === 0) {
    const empty = (
      <div className="rounded-xl bg-surface-raised ring-1 ring-surface-border">
        <EmptyState icon={ShieldOff} title="当前账户无用户管理权限。" />
      </div>
    );
    return embedded ? (
      empty
    ) : (
      <PageContainer size="wide">{empty}</PageContainer>
    );
  }

  const content = (
    <div className="space-y-5">
      <Tabs value={tab} onValueChange={(v) => setTab(v as Tab)}>
        <div className="border-b border-surface-border">
          <TabsList
            variant="line"
            aria-label="用户管理分区"
            className="h-10 gap-4 p-0 group-data-horizontal/tabs:h-10"
          >
            {tabs.map((item) => (
              <TabsTrigger
                key={item.key}
                value={item.key}
                className="flex-none px-0.5 group-data-horizontal/tabs:after:-bottom-px"
              >
                {item.label}
              </TabsTrigger>
            ))}
          </TabsList>
        </div>
      </Tabs>

      {(notice || error) && (
        <div className="space-y-2">
          {notice && (
            <div
              role="status"
              className="rounded-lg bg-success/10 px-3 py-2 text-body text-success"
            >
              {notice}
            </div>
          )}
          <FormError message={error} />
        </div>
      )}

      {tab === 'users' && canManageUsers && (
        <UserListTab
          currentUser={currentUser}
          setNotice={setNotice}
          setError={setError}
        />
      )}
      {tab === 'invites' && canManageInvites && (
        <InviteCodesTab
          currentUser={currentUser}
          setNotice={setNotice}
          setError={setError}
        />
      )}
      {tab === 'audit' && canViewAudit && <AuditLogTab setError={setError} />}
    </div>
  );

  if (embedded) return content;

  return (
    <PageContainer size="wide" className="space-y-6">
      <PhonePageHeader title="用户管理" />
      <PageHeader
        title="用户管理"
        subtitle="账户、邀请码与审计日志"
        className="phone:hidden"
      />
      {content}
    </PageContainer>
  );
}
