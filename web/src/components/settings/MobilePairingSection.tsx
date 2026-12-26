import { useEffect, useState, type FormEvent } from 'react';
import { Copy, Loader2, QrCode, RefreshCw } from 'lucide-react';
import { toast } from 'sonner';

import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { PasswordInput } from '@/components/common/PasswordInput';
import { api } from '../../api/client';
import { authErrorCode, authErrorMessage } from '../../lib/auth-errors';
import { copyToClipboard } from '../../utils/clipboard';
import { APP_BASE } from '../../utils/url';
import { SettingsGroup, SettingsRow, SettingsSection } from './SettingsLayout';
import { CodeInput } from './TwoFactorSection';

interface IssuedPairPayload {
  code: string;
  pair_url: string;
  qr_data_url: string;
  expires_at: string;
  ttl_seconds: number;
}

/**
 * 设置 > 安全: a single-use QR code that signs a native client in. The app
 * gets a session of its own, so making one takes the password and, with
 * two-factor on, a code.
 */
export function MobilePairingSection() {
  const [issued, setIssued] = useState<IssuedPairPayload | null>(null);
  const [remainingSec, setRemainingSec] = useState(0);
  const [open, setOpen] = useState(false);
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [needsCode, setNeedsCode] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!issued) return;
    // Counted from its arrival: the device's clock may differ from the server's.
    const deadline = Date.now() + issued.ttl_seconds * 1000;
    const update = () =>
      setRemainingSec(Math.max(0, Math.ceil((deadline - Date.now()) / 1000)));
    update();
    const timer = window.setInterval(update, 1000);
    return () => window.clearInterval(timer);
  }, [issued]);

  const start = () => {
    setPassword('');
    setCode('');
    setError(null);
    setOpen(true);
    // Should this fail, the server asks for the code (MFA_REQUIRED).
    void api
      .get<{ enabled: boolean }>('/api/auth/2fa')
      .then((status) => setNeedsCode(status.enabled))
      .catch(() => undefined);
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const next = await api.post<IssuedPairPayload>('/api/auth/pair-codes', {
        password,
        ...(needsCode ? { code: code.trim() } : {}),
        base_path: APP_BASE,
      });
      setRemainingSec(next.ttl_seconds);
      setIssued(next);
      setOpen(false);
    } catch (err) {
      // A code is spent once checked; the next try needs a fresh one.
      if (authErrorCode(err) !== 'CURRENT_PASSWORD_INCORRECT') setCode('');
      if (authErrorCode(err) === 'MFA_REQUIRED') setNeedsCode(true);
      setError(authErrorMessage(err, '生成配对二维码失败，请稍后重试'));
    } finally {
      setBusy(false);
    }
  };

  const copyLink = (link: string) => {
    void copyToClipboard(link)
      .then(() => toast.success('配对链接已复制'))
      .catch(() => toast.error('复制失败，请手动选择复制'));
  };

  const expired = remainingSec === 0;

  return (
    <SettingsSection
      title="Apple 客户端扫码配对"
      description="用一次性二维码登录 HappyClaw 的 iOS / iPadOS / macOS 客户端，不用在客户端里输入密码"
    >
      <SettingsGroup>
        <SettingsRow
          label="配对二维码"
          description="120 秒内有效，只能用一次。拿到它的人可以登录你的账号，不要发给别人"
          control={
            <Button type="button" variant="outline" size="sm" onClick={start}>
              {issued ? (
                <RefreshCw className="size-3.5" />
              ) : (
                <QrCode className="size-3.5" />
              )}
              {issued ? '重新生成' : '生成二维码'}
            </Button>
          }
        />
        {issued && (
          <div className="flex flex-col items-center gap-4 px-4 py-4 sm:flex-row">
            <img
              src={issued.qr_data_url}
              alt="客户端配对二维码"
              className={`size-44 shrink-0 rounded-lg bg-white p-1 ${expired ? 'opacity-20' : ''}`}
            />
            <div className="min-w-0 space-y-2">
              <p className="text-body">
                打开 HappyClaw 客户端，选择「扫码配对」扫描二维码
              </p>
              <p
                className="text-caption text-muted-foreground tabular-nums"
                aria-live={expired ? 'polite' : undefined}
              >
                {expired
                  ? '二维码已过期，请重新生成'
                  : `剩余 ${remainingSec} 秒`}
              </p>
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={expired}
                onClick={() => copyLink(issued.pair_url)}
              >
                <Copy className="size-3.5" />
                复制配对链接
              </Button>
            </div>
          </div>
        )}
      </SettingsGroup>

      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="sm:max-w-md" autoFocusOnPhone={!needsCode}>
          <form onSubmit={submit} className="grid gap-4">
            <DialogHeader>
              <DialogTitle>生成配对二维码</DialogTitle>
              <DialogDescription>
                {needsCode
                  ? '扫码的设备会登录你的账号。先输入当前密码和验证器 App 上的验证码确认是你本人。'
                  : '扫码的设备会登录你的账号。先输入当前密码确认是你本人。'}
              </DialogDescription>
            </DialogHeader>
            {error && (
              <p role="alert" className="text-body text-error">
                {error}
              </p>
            )}
            <PasswordInput
              id="pairing-password"
              value={password}
              onChange={(event) => setPassword(event.target.value)}
              placeholder="当前密码"
              aria-label="当前密码"
              autoComplete="current-password"
              autoFocus
            />
            {needsCode && (
              <CodeInput
                id="pairing-code"
                value={code}
                onChange={setCode}
                allowRecovery
              />
            )}
            <DialogFooter>
              <Button
                type="button"
                variant="outline"
                onClick={() => setOpen(false)}
              >
                取消
              </Button>
              <Button
                type="submit"
                disabled={
                  busy || !password || (needsCode && code.trim().length < 6)
                }
              >
                {busy && <Loader2 className="animate-spin" />}
                生成
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </SettingsSection>
  );
}
