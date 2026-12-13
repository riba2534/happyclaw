import { useEffect, useState } from 'react';
import {
  Check,
  Copy,
  Loader2,
  QrCode,
  RefreshCw,
  Smartphone,
} from 'lucide-react';
import { toast } from 'sonner';

import { Button } from '@/components/ui/button';
import { api } from '../../api/client';
import { SettingsGroup, SettingsRow, SettingsSection } from './SettingsLayout';
import { getErrorMessage } from './types';

interface IssuedPairPayload {
  code: string;
  pair_url: string;
  qr_data_url: string;
  expires_at: string;
  ttl_seconds: number;
}

export function MobilePairingSection() {
  const [issued, setIssued] = useState<IssuedPairPayload | null>(null);
  const [loading, setLoading] = useState(false);
  const [copied, setCopied] = useState(false);
  const [remainingSec, setRemainingSec] = useState(0);

  useEffect(() => {
    if (!issued) {
      setRemainingSec(0);
      return;
    }
    const update = () => {
      const ms = Date.parse(issued.expires_at) - Date.now();
      setRemainingSec(Math.max(0, Math.ceil(ms / 1000)));
    };
    update();
    const timer = window.setInterval(update, 1000);
    return () => window.clearInterval(timer);
  }, [issued]);

  const generateCode = async () => {
    setLoading(true);
    setCopied(false);
    try {
      const res = await api.post<IssuedPairPayload>('/api/auth/pair-codes', {});
      setIssued(res);
    } catch (error) {
      toast.error(getErrorMessage(error, '生成配对二维码失败，请稍后重试'));
    } finally {
      setLoading(false);
    }
  };

  const copyLink = async () => {
    if (!issued) return;
    try {
      await navigator.clipboard.writeText(issued.pair_url);
      setCopied(true);
      toast.success('已复制配对链接');
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      toast.error('复制失败，请手动复制链接');
    }
  };

  const expired = !!issued && remainingSec === 0;

  return (
    <SettingsSection
      title="Apple 客户端扫码配对"
      description="使用一次性 120 秒配对码快速登录 HappyClaw iOS / iPadOS / macOS，无需输入密码。"
    >
      <SettingsGroup>
        <SettingsRow
          label="生成配对二维码"
          description="二维码内仅含一次性短命配对码，扫描确认后即刻失效"
          control={
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={loading}
              onClick={() => void generateCode()}
            >
              {loading ? (
                <Loader2 className="size-3.5 animate-spin" />
              ) : issued ? (
                <RefreshCw className="size-3.5" />
              ) : (
                <QrCode className="size-3.5" />
              )}
              {issued ? '重新生成' : '生成二维码'}
            </Button>
          }
        />

        {issued && (
          <div className="px-4 pb-4 pt-2 flex flex-col sm:flex-row items-center gap-5 border-t border-border/50">
            <div className="relative rounded-xl border border-border bg-white p-2.5 shadow-xs shrink-0">
              <img
                src={issued.qr_data_url}
                alt="HappyClaw 客户端配对二维码"
                className={`size-44 rounded-md ${expired ? 'opacity-25 blur-[1px]' : ''}`}
              />
              {expired && (
                <div className="absolute inset-0 flex items-center justify-center">
                  <Button
                    type="button"
                    size="sm"
                    onClick={() => void generateCode()}
                  >
                    已过期，刷新
                  </Button>
                </div>
              )}
            </div>

            <div className="flex-1 min-w-0 space-y-2.5 text-sm">
              <div className="flex items-center gap-2 font-medium">
                <Smartphone className="size-4 text-primary-text" />
                <span>打开 HappyClaw App →「扫码配对」扫描左侧二维码</span>
              </div>
              <p className="text-xs text-muted-foreground">
                {expired
                  ? '该配对码已过期，请点击重新生成。'
                  : `有效期剩余 ${remainingSec} 秒 · 仅限单次使用`}
              </p>
              <div className="flex flex-wrap items-center gap-2 pt-1">
                <Button
                  type="button"
                  size="sm"
                  variant="secondary"
                  disabled={expired}
                  onClick={() => void copyLink()}
                >
                  {copied ? (
                    <Check className="size-3.5 text-success" />
                  ) : (
                    <Copy className="size-3.5" />
                  )}
                  {copied ? '已复制配对链接' : '复制配对链接'}
                </Button>
              </div>
            </div>
          </div>
        )}
      </SettingsGroup>
    </SettingsSection>
  );
}
