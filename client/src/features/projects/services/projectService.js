import { supabase } from '@/api/supabase';
import { API_BASE } from '@/api/api';

export const projectService = {
    async getProjects() {
        const { data: { session } } = await supabase.auth.getSession();
        const response = await fetch(`${API_BASE}/api/projects`, {
            headers: { 'Authorization': `Bearer ${session?.access_token}` }
        });
        if (!response.ok) return [];
        return await response.json();
    },

    async createProject(projectData) {
        const { data: { session } } = await supabase.auth.getSession();
        const response = await fetch(`${API_BASE}/api/projects`, {
            method: 'POST',
            headers: {
                'Authorization': `Bearer ${session?.access_token}`,
                'Content-Type': 'application/json'
            },
            body: JSON.stringify(projectData)
        });
        if (!response.ok) {
            const body = await response.json().catch(() => ({}));
            throw new Error(body.message || body.error || "Failed to create project");
        }
        return await response.json();
    },

    async getProjectById(id) {
        const { data: { session } } = await supabase.auth.getSession();
        const response = await fetch(`${API_BASE}/api/projects/${id}`, {
            headers: { 'Authorization': `Bearer ${session?.access_token}` }
        });
        if (!response.ok) {
            const body = await response.json().catch(() => ({}));
            throw new Error(body.message || body.error || "Failed to fetch project details");
        }
        return await response.json();
    }
};
