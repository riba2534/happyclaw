import { useEffect, useState } from 'react';
import { Dices, Loader2 } from 'lucide-react';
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
import { Input } from '@/components/ui/input';
import { Switch } from '@/components/ui/switch';
import { Textarea } from '@/components/ui/textarea';
import {
  useChannelAccountsStore,
  type ChannelAccount,
} from '../../../stores/channel-accounts';
import { SettingsField, SettingsGroup } from '../SettingsLayout';
import { SettingsSwitchRow } from '../SettingsFormControls';

export const ESCALATION_DEFAULT_LABEL = '发起 Oncall';
const LABEL_MAX = 20;
const SECRET_MIN = 16;

/** 32 random bytes as hex: long enough for the receiver's HMAC key. */
export function generateEscalationSecret(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join(
    '',
  );
}

/** One chat ID per line (commas and spaces also separate); blanks dropped. */
export function parseChatIdInput(text: string): string[] {
  return text
    .split(/[\s,，]+/)
    .map((item) => item.trim())
    .filter(Boolean);
}

function apiMessage(error: unknown, fallback: string) {
  return error instanceof Error && error.message ? error.message : fallback;
}

export function EscalationDialog({
  account,
  onClose,
}: {
  account: ChannelAccount | null;
  onClose: () => void;
}) {
  const saveEscalation = useChannelAccountsStore(
    (state) => state.saveEscalation,
  );
  const [enabled, setEnabled] = useState(false);
  const [chatIds, setChatIds] = useState('');
  const [label, setLabel] = useState('');
  const [endpoint, setEndpoint] = useState('');
  const [secret, setSecret] = useState('');
  const [secretConfigured, setSecretConfigured] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const accountId = account?.id;
  const stored = account?.options?.escalation;

  useEffect(() => {
    if (!accountId) return;
    setEnabled(stored?.enabled ?? false);
    setChatIds((stored?.chatIds ?? []).join('\n'));
    setLabel(stored?.buttonLabel ?? '');
    setEndpoint(stored?.endpoint ?? '');
    setSecret('');
    setSecretConfigured(stored?.secretConfigured ?? false);
    setError(null);
    // Re-seed only when the dialog opens for another account.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [accountId]);

  const submit = async () => {
    if (!account) return;
    const ids = parseChatIdInput(chatIds);
    if (Array.from(label.trim()).length > LABEL_MAX) {
      return setError(`按钮文案最多 ${LABEL_MAX} 个字`);
    }
    if (secret && secret.trim().length < SECRET_MIN) {
      return setError(`签名密钥至少 ${SECRET_MIN} 个字符`);
    }
    if (enabled && !endpoint.trim())
      return setError('启用前请填写 Webhook 地址');
    if (enabled && !secret && !secretConfigured) {
      return setError('启用前请设置签名密钥');
    }
    setSaving(true);
    setError(null);
    try {
      await saveEscalation(account.id, {
        enabled,
        chatIds: ids,
        buttonLabel: label.trim() || null,
        endpoint: endpoint.trim() || null,
        ...(secret ? { secret: secret.trim() } : {}),
      });
      toast.success('升级处理设置已保存');
      onClose();
    } catch (err) {
      setError(apiMessage(err, '保存升级处理设置失败'));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog
      open={!!account}
      onOpenChange={(value) => !value && !saving && onClose()}
    >
      <DialogContent className="sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>升级处理按钮</DialogTitle>
          <DialogDescription>
            在白名单群聊的最终回复卡片上显示一个按钮。点击后，问题和回答会以签名的
            JSON 发送到你的 HTTPS Webhook，返回的群链接或说明会回复在原卡片下。
          </DialogDescription>
        </DialogHeader>
        {account && (
          <div className="space-y-5">
            <SettingsGroup>
              <SettingsSwitchRow
                label="启用按钮"
                description="私聊和已开启团队模式的群不显示按钮。"
                htmlFor="escalation-enabled"
                control={
                  <Switch
                    id="escalation-enabled"
                    checked={enabled}
                    onCheckedChange={setEnabled}
                  />
                }
              />
            </SettingsGroup>
            <SettingsField
              label="群白名单"
              htmlFor="escalation-chats"
              description="群 ID（oc_ 开头），每行一个，最多 500 个。只有这些群显示按钮。"
            >
              <Textarea
                id="escalation-chats"
                variant="code"
                rows={4}
                value={chatIds}
                placeholder="oc_xxxxxxxxxxxxxxxx"
                onChange={(event) => setChatIds(event.target.value)}
              />
            </SettingsField>
            <SettingsField
              label="按钮文案"
              htmlFor="escalation-label"
              description={`留空使用“${ESCALATION_DEFAULT_LABEL}”，最多 ${LABEL_MAX} 个字。`}
            >
              <Input
                id="escalation-label"
                value={label}
                maxLength={LABEL_MAX * 2}
                placeholder={ESCALATION_DEFAULT_LABEL}
                onChange={(event) => setLabel(event.target.value)}
              />
            </SettingsField>
            <SettingsField
              label="Webhook 地址"
              htmlFor="escalation-endpoint"
              description="必须是 https。请求格式和签名校验见 docs/escalation-webhook.md。"
            >
              <Input
                id="escalation-endpoint"
                variant="code"
                value={endpoint}
                placeholder="https://example.com/hooks/escalate"
                onChange={(event) => setEndpoint(event.target.value)}
              />
            </SettingsField>
            <SettingsField
              label="签名密钥"
              htmlFor="escalation-secret"
              description={
                secretConfigured
                  ? '已设置。留空保持不变；填写会替换旧密钥，接收方需同步更新。'
                  : `用于计算 HMAC-SHA256 签名，至少 ${SECRET_MIN} 个字符。保存后不再显示。`
              }
            >
              <div className="flex gap-2">
                <Input
                  id="escalation-secret"
                  variant="code"
                  type="password"
                  autoComplete="new-password"
                  value={secret}
                  placeholder={secretConfigured ? '••••••••（保持不变）' : ''}
                  onChange={(event) => setSecret(event.target.value)}
                />
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => setSecret(generateEscalationSecret())}
                >
                  <Dices className="size-3.5" />
                  随机生成
                </Button>
              </div>
            </SettingsField>
            {error && (
              <p role="alert" className="text-caption text-error">
                {error}
              </p>
            )}
          </div>
        )}
        <DialogFooter>
          <Button
            type="button"
            variant="outline"
            disabled={saving}
            onClick={onClose}
          >
            取消
          </Button>
          <Button type="button" disabled={saving} onClick={() => void submit()}>
            {saving && <Loader2 className="size-3.5 animate-spin" />}
            保存
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
