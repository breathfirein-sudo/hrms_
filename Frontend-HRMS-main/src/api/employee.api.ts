import api from './axios'

export type Employee = {
  id: string
  employeeCode: string
  firstName: string
  lastName: string
  email: string
  personalEmail?: string
  phone?: string
  gender?: string
  bloodGroup?: string
  photo?: string
  signature?: string
  joiningDate: string
  salaryGross: number
  status: 'ACTIVE' | 'INACTIVE' | 'ON_LEAVE' | 'TERMINATED'
  department?: {
    name: string
  }
  designation?: {
    title: string
  }
  manager?: {
    firstName: string
    lastName: string
  }
  hrUser?: {
    firstName: string
    lastName: string
  }
}

export const employeeApi = {
  list: (params?: { compact?: string; status?: string }) =>
    api.get<{ success: boolean; data: Employee[] }>('/employees', { params }),
  create: (data: {
    employeeCode: string
    firstName: string
    lastName: string
    email: string
    phone?: string
    gender?: string
    departmentName?: string
    designationTitle?: string
    salaryGross?: number
    hrUserId?: string
  }) => api.post<{ success: boolean; data: Employee }>('/employees', data),
  getNextCode: () => api.get<{ success: boolean; data: { nextCode: string; currentMax: number } }>('/employees/next-code'),
  delete: (id: string) => api.delete<{ success: boolean; data: any }>(`/employees/${id}`),
  getProfile: (params?: { lite?: string }) => api.get<{ success: boolean; data: any }>('/employees/me', { params }),
  updateProfile: (data: any) => api.put<{ success: boolean; data: any; message: string }>('/employees/me/profile', data),
  updateSignature: (signature: string) => api.put<{ success: boolean; data: { signature: string; signatureUploadCount?: number } }>('/employees/me/signature', { signature }),
  updatePhoto: (photo: string) => api.put<{ success: boolean; data: { photo: string; photoUploadCount?: number } }>('/employees/me/photo', { photo }),
  getById: (id: string, params?: { idCard?: string; forEdit?: string }) =>
    api.get<{ success: boolean; data: any }>(`/employees/${id}`, { params }),
  update: (id: string, formData: FormData) => api.put<{ success: boolean; data: any }>(`/employees/${id}`, formData, {
    headers: { 'Content-Type': 'multipart/form-data' }
  }),
  updateStatus: (id: string, status: 'ACTIVE' | 'INACTIVE') =>
    api.patch<{ success: boolean; data: any; message: string }>(`/employees/${id}/status`, { status }),
  updateIdCard: (
    id: string,
    data: {
      fullName?: string
      designation?: string
      employeeCode?: string
      phone?: string
      bloodGroup?: string
      photo?: string
      signature?: string
    }
  ) => api.patch<{ success: boolean; data: Employee; message: string }>(`/employees/${id}/id-card`, data),
  updateShift: (id: string, shift: string) => api.put<{ success: boolean; data: any }>(`/employees/${id}/shift`, { shift }),
  uploadDocument: (formData: FormData) => api.post<{ success: boolean; data: any }>('/employees/me/documents', formData, {
    headers: { 'Content-Type': 'multipart/form-data' }
  }),
  getRequests: () => api.get<{ success: boolean; data: any[] }>('/employees/requests'),
  createRequest: (data: { type: string, priority: string, description: string }) => api.post<{ success: boolean; data: any }>('/employees/requests', data),
  deleteRequest: (id: string) => api.delete<{ success: boolean; data: any }>(`/employees/requests/${id}`),
}
