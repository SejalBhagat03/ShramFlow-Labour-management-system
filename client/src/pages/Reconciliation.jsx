import React, { useState, useEffect } from 'react';
import {
  ShieldAlert,
  ShieldCheck,
  TrendingDown,
  Check,
  X,
  AlertOctagon,
  Loader2,
  Sparkles,
} from 'lucide-react';
import { AppLayout } from '@/layouts/AppLayout';
import { PageHeader } from '@/features/shared/components/PageHeader';
import { Button } from '@/components/ui/button';
import { useAuth } from '@/features/auth/hooks/useAuth';
import { toast } from 'sonner';

const Reconciliation = () => {
  const { authFetch } = useAuth();
  const [claims, setClaims] = useState([]);
  const [loading, setLoading] = useState(true);

  const fetchReconciliationReport = React.useCallback(async () => {
    setLoading(true);
    try {
      const res = await authFetch('/api/reconciliation/report');
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.success) {
        setClaims(data.results || []);
      } else {
        toast.error(data.error || 'Could not load reconciliation report');
      }
    } catch {
      toast.error('Could not load reconciliation report');
    } finally {
      setLoading(false);
    }
  }, [authFetch]);

  useEffect(() => {
    fetchReconciliationReport();
  }, [fetchReconciliationReport]);

  const handleApply = async (id, adjustedAmount, trustScore, flag) => {
    try {
      const res = await authFetch(`/api/reconciliation/apply/${id}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ adjustedAmount, trustScore, flag }),
      });
      const data = await res.json().catch(() => ({}));

      if (res.ok && data.success) {
        toast.success('Adjustment applied and approved!');
        setClaims((prev) => prev.filter((c) => c.id !== id));
      } else {
        toast.error(data.error || 'Failed to apply adjustment');
      }
    } catch {
      toast.error('Network error while applying adjustment');
    }
  };

  const handleReject = async (id) => {
    try {
      const res = await authFetch(`/api/work/${id}/status`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          status: 'rejected',
          rejected_reason: 'Rejected during AI reconciliation',
        }),
      });
      const data = await res.json().catch(() => ({}));

      if (res.ok && data.id) {
        toast.success('Claim rejected');
        setClaims((prev) => prev.filter((c) => c.id !== id));
      } else {
        toast.error(data.error || 'Failed to reject claim');
      }
    } catch {
      toast.error('Failed to reject claim');
    }
  };

  return (
    <AppLayout>
      <div className="space-y-8 animate-fade-in pb-12">
        <PageHeader
          eyebrow="Trust Intelligence"
          eyebrowIcon={Sparkles}
          title="AI Trust &"
          accent="Reconciliation"
          description="Review labour claims, trust scores, and AI adjustments."
          descriptionIcon={ShieldCheck}
        />

        {loading ? (
          <div className="flex flex-col items-center justify-center py-24">
            <Loader2 className="w-10 h-10 animate-spin text-primary mb-4" />
            <p className="text-sm font-medium text-muted-foreground">
              Running AI Reconciliation Engine...
            </p>
          </div>
        ) : claims.length === 0 ? (
          <div className="glass-strong rounded-3xl border border-border/60 p-12 text-center shadow-soft">
            <ShieldCheck className="w-16 h-16 text-primary mx-auto mb-4" />
            <h2 className="text-xl font-bold text-foreground">All Clear!</h2>
            <p className="text-sm text-muted-foreground mt-2">
              There are no pending claims to reconcile.
            </p>
          </div>
        ) : (
          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-6">
            {claims.map((claim) => {
              const isSuspicious = claim.reconciliation?.trustScore < 70;
              const hasAdjustment =
                claim.reconciliation?.adjustedAmount < (claim.meters || claim.work_done);

              return (
                <div
                  key={claim.id}
                  className={`bg-card rounded-2xl shadow-soft border overflow-hidden ${
                    isSuspicious ? 'border-destructive/30' : 'border-border'
                  }`}
                >
                  <div
                    className={`p-4 border-b flex justify-between items-center ${
                      isSuspicious
                        ? 'bg-destructive/5 border-destructive/20'
                        : 'bg-muted/40 border-border'
                    }`}
                  >
                    <div className="flex items-center gap-2">
                      {isSuspicious ? (
                        <ShieldAlert className="w-5 h-5 text-destructive" />
                      ) : (
                        <ShieldCheck className="w-5 h-5 text-primary" />
                      )}
                      <span className="font-semibold text-sm text-foreground">
                        Trust Score: {claim.reconciliation?.trustScore ?? 100}
                      </span>
                    </div>
                    <span className="text-xs font-medium text-muted-foreground">{claim.date}</span>
                  </div>

                  <div className="p-5 space-y-4">
                    <div>
                      <h3 className="font-bold text-foreground">
                        {claim.labourers?.name || 'Unknown Labourer'}
                      </h3>
                      <p className="text-xs text-muted-foreground mt-0.5">
                        {claim.projects?.name || 'General Task'} • {claim.task_type}
                      </p>
                    </div>

                    <div className="flex items-center justify-between p-3 bg-muted/40 rounded-xl border border-border/60">
                      <div>
                        <p className="section-label mb-1">Claimed</p>
                        <p className="font-bold text-foreground">
                          {claim.meters || claim.work_done} m
                        </p>
                      </div>
                      {hasAdjustment && (
                        <>
                          <TrendingDown className="w-5 h-5 text-destructive" />
                          <div className="text-right">
                            <p className="text-[10px] font-black text-primary uppercase tracking-widest mb-1">
                              AI Suggestion
                            </p>
                            <p className="font-bold text-primary">
                              {Math.round(claim.reconciliation.adjustedAmount)} m
                            </p>
                          </div>
                        </>
                      )}
                    </div>

                    {claim.reconciliation?.flag && (
                      <div className="flex items-start gap-2 text-xs text-destructive bg-destructive/10 border border-destructive/20 p-3 rounded-xl">
                        <AlertOctagon className="w-4 h-4 mt-0.5 shrink-0" />
                        <p>{claim.reconciliation.flag}</p>
                      </div>
                    )}

                    <div className="pt-2 flex gap-3">
                      <Button
                        variant="outline"
                        onClick={() => handleReject(claim.id)}
                        className="flex-1 rounded-xl border-destructive/30 text-destructive hover:bg-destructive/10 hover:text-destructive"
                      >
                        <X className="w-4 h-4 mr-1" /> Reject
                      </Button>
                      <Button
                        onClick={() =>
                          handleApply(
                            claim.id,
                            claim.reconciliation?.adjustedAmount ?? claim.meters ?? claim.work_done,
                            claim.reconciliation?.trustScore ?? 100,
                            claim.reconciliation?.flag
                          )
                        }
                        className="flex-[2] rounded-xl font-bold shadow-glow-sm"
                      >
                        <Check className="w-4 h-4 mr-1" />
                        {hasAdjustment ? 'Apply Fix & Approve' : 'Approve Claim'}
                      </Button>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </AppLayout>
  );
};

export default Reconciliation;
