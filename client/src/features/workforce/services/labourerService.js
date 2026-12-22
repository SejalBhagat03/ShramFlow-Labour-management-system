import { supabase } from '@/api/supabase';
import { API_BASE } from '@/api/api';

async function getAuthHeaders() {
  const {
    data: { session },
  } = await supabase.auth.getSession();
  const token = session?.access_token;
  if (!token) {
    throw new Error('Authentication required');
  }
  return { Authorization: `Bearer ${token}` };
}

/**
 * LabourerService
 * Handles labourer profile operations.
 */
export const labourerService = {
  async getLabourerByUserId(userId) {
    const { data, error, status } = await supabase
      .from('labourers')
      .select('*')
      .eq('user_id', userId)
      .maybeSingle();

    if (error) {
      console.error('Labourer profile fetch error:', error);
      if (status === 400 || status === 406) {
        return {
          id: 'placeholder',
          user_id: userId,
          name: 'Labourer (Loading...)',
          status: 'active',
        };
      }
      throw error;
    }

    if (!data) {
      return { id: 'placeholder', user_id: userId, name: 'New Labourer', status: 'pending' };
    }

    return data;
  },

  async getLabourerById(id) {
    const headers = await getAuthHeaders();
    const response = await fetch(`${API_BASE}/api/labourers/${id}`, { headers });

    if (!response.ok) {
      const error = await response.json().catch(() => ({}));
      throw new Error(error.error || 'Failed to fetch labourer');
    }

    return await response.json();
  },

  async getTrustScore(labourerId) {
    const { data, error } = await supabase
      .from('labourers')
      .select('trust_score, fraud_score')
      .eq('id', labourerId)
      .single();

    if (error) throw error;
    return Math.max(0, (Number(data?.trust_score) || 0) - (Number(data?.fraud_score) || 0));
  },

  async updateLabourer(id, updates) {
    const authHeaders = await getAuthHeaders();
    const response = await fetch(`${API_BASE}/api/labourers/${id}`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        ...authHeaders,
      },
      body: JSON.stringify(updates),
    });

    if (!response.ok) {
      const error = await response.json().catch(() => ({}));
      throw new Error(error.error || 'Failed to update labourer');
    }

    return await response.json();
  },

  async getWorkHistory(id) {
    const headers = await getAuthHeaders();
    const response = await fetch(`${API_BASE}/api/labourers/${id}/history`, { headers });

    if (!response.ok) {
      const error = await response.json().catch(() => ({}));
      throw new Error(error.error || 'Failed to fetch work history');
    }

    return await response.json();
  },
};
