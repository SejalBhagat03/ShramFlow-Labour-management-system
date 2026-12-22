import React, { useState } from 'react';
import { AppLayout } from '@/layouts/AppLayout';
import { PageHeader } from '@/features/shared/components/PageHeader';
import { useTranslation } from 'react-i18next';
import {
  Users,
  Shield,
  Search,
  MoreVertical,
  Trash2,
  UserCheck,
  UserX,
  Filter,
  ArrowRightLeft,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { useQuery, useMutation, useQueryClient, keepPreviousData } from '@tanstack/react-query';
import { useAuth } from '@/features/auth/hooks/useAuth';
import { toast } from 'sonner';
import { Skeleton } from '@/components/ui/skeleton';
import { Pagination } from '@/features/shared/components/Pagination';

const UserManagement = () => {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const { authFetch } = useAuth();
  const [search, setSearch] = useState('');
  const [page, setPage] = useState(1);

  // Fetch Users
  const { data, isLoading } = useQuery({
    queryKey: ['users', page, search],
    queryFn: async () => {
      const response = await authFetch(
        `/api/users?page=${page}&search=${encodeURIComponent(search)}`
      );
      if (!response.ok) {
        const error = await response.json().catch(() => ({}));
        throw new Error(error.error || 'Failed to fetch users');
      }
      return await response.json();
    },
    placeholderData: keepPreviousData,
  });

  const users = data?.users || [];
  const pagination = data?.pagination || { total: 0, totalPages: 1 };

  // Mutation: Update Role
  const updateRoleMutation = useMutation({
    mutationFn: async ({ userId, role }) => {
      const response = await authFetch(`/api/users/${userId}/role`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ role }),
      });
      if (!response.ok) {
        const error = await response.json().catch(() => ({}));
        throw new Error(error.error || 'Failed to update role');
      }
      return await response.json();
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['users'] });
      toast.success('User role updated successfully');
    },
    onError: (err) => {
      toast.error(err.message || 'Failed to update role');
    },
  });

  // Mutation: Delete User
  const deleteUserMutation = useMutation({
    mutationFn: async (userId) => {
      const response = await authFetch(`/api/users/${userId}`, { method: 'DELETE' });
      if (!response.ok) {
        const error = await response.json().catch(() => ({}));
        throw new Error(error.error || 'Failed to delete user');
      }
      return await response.json();
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['users'] });
      toast.success('User deleted successfully');
    },
    onError: (err) => {
      toast.error(err.message || 'Failed to delete user');
    },
  });

  const handleRoleChange = (userId, newRole) => {
    updateRoleMutation.mutate({ userId, role: newRole });
  };

  const handleDeleteUser = (userId) => {
    if (
      window.confirm('Are you sure you want to delete this user? This action cannot be undone.')
    ) {
      deleteUserMutation.mutate(userId);
    }
  };

  const RoleBadge = ({ role }) => {
    const variants = {
      superadmin: 'bg-destructive/10 text-destructive border-destructive/20',
      supervisor: 'bg-primary/10 text-primary border-primary/20',
      labour: 'bg-secondary text-secondary-foreground border-border',
    };
    return (
      <span
        className={`px-2.5 py-0.5 rounded-full text-[10px] font-black uppercase tracking-widest border ${variants[role] || 'bg-muted text-muted-foreground border-border'}`}
      >
        {role}
      </span>
    );
  };

  return (
    <AppLayout>
      <div className="space-y-8 animate-fade-in pb-10">
        <PageHeader
          eyebrow="System Authority"
          eyebrowIcon={Shield}
          title="User"
          accent="Access Control"
          description="Manage software permissions and administrative roles across the platform."
          descriptionIcon={Users}
        />

        {/* Filters */}
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4 md:gap-6">
          <div className="sm:col-span-1 lg:col-span-3 relative group">
            <Search className="absolute left-4 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground group-focus-within:text-primary transition-colors" />
            <Input
              placeholder="Search by name or email..."
              className="pl-12 h-12 bg-card border-border rounded-[1.25rem] text-sm font-medium shadow-soft focus:border-primary focus:ring-primary/10 transition-all w-full"
              value={search}
              onChange={(e) => {
                setSearch(e.target.value);
                setPage(1);
              }}
            />
          </div>
          <div className="glass-strong p-4 rounded-[1.25rem] flex items-center gap-3 shadow-soft border border-border/60">
            <div className="w-10 h-10 rounded-xl bg-primary/10 flex items-center justify-center text-primary shrink-0">
              <Filter className="h-5 w-5" />
            </div>
            <div className="min-w-0">
              <p className="section-label leading-none mb-1">Total Users</p>
              <p className="text-lg font-black text-foreground truncate">{pagination.total}</p>
            </div>
          </div>
        </div>

        {/* Table - Responsive View */}
        <div className="glass-strong rounded-[2rem] shadow-soft overflow-hidden border border-border/60">
          <div className="overflow-x-auto">
            <Table>
              <TableHeader>
                <TableRow className="bg-muted/40 hover:bg-muted/40 border-b border-border">
                  <TableHead className="pl-6 md:pl-8 py-5 section-label">Identity</TableHead>
                  <TableHead className="py-5 section-label text-center">Role</TableHead>
                  <TableHead className="hidden md:table-cell py-5 section-label">Organization</TableHead>
                  <TableHead className="hidden lg:table-cell py-5 section-label">Joined</TableHead>
                  <TableHead className="pr-6 md:pr-8 text-right section-label">Actions</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {isLoading ? (
                  [...Array(5)].map((_, i) => (
                    <TableRow key={i}>
                      <TableCell colSpan={5} className="py-8 px-6 md:px-8">
                        <Skeleton className="h-10 w-full rounded-xl" />
                      </TableCell>
                    </TableRow>
                  ))
                ) : users.length === 0 ? (
                  <TableRow>
                    <TableCell colSpan={5} className="py-20 text-center">
                      <div className="flex flex-col items-center opacity-30">
                        <UserX className="h-12 w-12 mb-4" />
                        <p className="font-black text-sm uppercase tracking-widest">
                          No matching users found
                        </p>
                      </div>
                    </TableCell>
                  </TableRow>
                ) : (
                  users.map((u) => (
                    <TableRow key={u.id} className="hover:bg-slate-50/50 transition-colors group">
                      <td className="pl-6 md:pl-8 py-5">
                        <div className="flex flex-col">
                          <p className="font-black text-slate-900 text-sm tracking-tight truncate max-w-[120px] md:max-w-none">
                            {u.name}
                          </p>
                          <p className="text-[10px] md:text-[11px] text-slate-400 font-medium truncate max-w-[120px] md:max-w-none">
                            {u.email}
                          </p>
                        </div>
                      </td>
                      <td className="py-5 text-center">
                        <RoleBadge role={u.role} />
                      </td>
                      <td className="hidden md:table-cell py-5">
                        <span className="text-[11px] font-bold text-slate-500 uppercase tracking-widest">
                          {u.organization_id ? `${u.organization_id.substring(0, 8)}...` : 'N/A'}
                        </span>
                      </td>
                      <td className="hidden lg:table-cell py-5">
                        <span className="text-[11px] font-bold text-slate-400">
                          {new Date(u.created_at).toLocaleDateString()}
                        </span>
                      </td>
                      <td className="pr-6 md:pr-8 py-5 text-right">
                        <div className="flex items-center justify-end gap-1 md:gap-2">
                          <DropdownMenu>
                            <DropdownMenuTrigger asChild>
                              <Button
                                variant="ghost"
                                size="sm"
                                className="h-8 md:h-9 px-2 md:px-3 rounded-lg md:rounded-xl font-black text-[9px] md:text-[10px] uppercase tracking-widest hover:bg-primary/10 hover:text-primary transition-all"
                              >
                                <ArrowRightLeft className="h-3 md:h-3.5 w-3 md:w-3.5 mr-1 md:mr-2" />
                                <span className="hidden xs:inline">Role</span>
                              </Button>
                            </DropdownMenuTrigger>
                            <DropdownMenuContent
                              align="end"
                              className="rounded-2xl border-slate-100 shadow-xl p-2 w-48"
                            >
                              <DropdownMenuLabel className="text-[10px] font-black uppercase tracking-widest text-slate-400 px-3 py-2">
                                Select Access Level
                              </DropdownMenuLabel>
                              <DropdownMenuSeparator />
                              <DropdownMenuItem
                                onClick={() => handleRoleChange(u.id, 'superadmin')}
                                className="rounded-xl focus:bg-destructive/10 focus:text-destructive text-[10px] font-black uppercase tracking-widest p-3"
                              >
                                <Shield className="h-3.5 w-3.5 mr-2" />
                                Super Admin
                              </DropdownMenuItem>
                              <DropdownMenuItem
                                onClick={() => handleRoleChange(u.id, 'supervisor')}
                                className="rounded-xl focus:bg-primary/10 focus:text-primary text-[10px] font-black uppercase tracking-widest p-3"
                              >
                                <UserCheck className="h-3.5 w-3.5 mr-2" />
                                Supervisor
                              </DropdownMenuItem>
                              <DropdownMenuItem
                                onClick={() => handleRoleChange(u.id, 'labour')}
                                className="rounded-xl focus:bg-secondary focus:text-secondary-foreground text-[10px] font-black uppercase tracking-widest p-3"
                              >
                                <Users className="h-3.5 w-3.5 mr-2" />
                                Labour
                              </DropdownMenuItem>
                            </DropdownMenuContent>
                          </DropdownMenu>

                          <Button
                            variant="ghost"
                            size="icon"
                            className="h-8 md:h-9 w-8 md:w-9 rounded-lg md:rounded-xl text-slate-400 hover:text-rose-600 hover:bg-rose-50"
                            onClick={() => handleDeleteUser(u.id)}
                          >
                            <Trash2 className="h-3.5 md:h-4 w-3.5 md:w-4" />
                          </Button>
                        </div>
                      </td>
                    </TableRow>
                  ))
                )}
              </TableBody>
            </Table>
          </div>
        </div>

        <Pagination
          currentPage={page}
          totalPages={pagination.totalPages}
          onPageChange={setPage}
          isLoading={isLoading}
        />
      </div>
    </AppLayout>
  );
};

export default UserManagement;
