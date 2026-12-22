import { API_BASE } from '@/api/api';

/**
 * Service for Recycle Bin operations
 */
export const trashService = {
    /**
     * Get all trash items
     */
    getTrash: async (token) => {
        const response = await fetch(`${API_BASE}/api/trash`, {
            headers: {
                'Authorization': `Bearer ${token}`
            }
        });
        if (!response.ok) throw new Error('Failed to fetch trash');
        return response.json();
    },

    /**
     * Restore an item
     */
    restore: async (id, token) => {
        const response = await fetch(`${API_BASE}/api/trash/restore/${id}`, {
            method: 'POST',
            headers: {
                'Authorization': `Bearer ${token}`
            }
        });
        if (!response.ok) throw new Error('Failed to restore item');
        return response.json();
    },

    /**
     * Permanently delete an item
     */
    permanentDelete: async (id, token) => {
        const response = await fetch(`${API_BASE}/api/trash/${id}`, {
            method: 'DELETE',
            headers: {
                'Authorization': `Bearer ${token}`
            }
        });
        if (!response.ok) throw new Error('Failed to delete item permanently');
        return response.json();
    }
};
