import { describe, it, expect, vi, beforeEach } from 'vitest';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import { app } from '../src/app.js';
import { prisma } from '../src/db/prisma.js';
import { env } from '../src/config/env.js';
import { CodeGenerator } from '../src/utils/codeGenerator.js';
import { AreaService } from '../src/services/area.service.js';
import { SurnameService } from '../src/services/surname.service.js';
import { FirmService } from '../src/services/firm.service.js';

describe('Master Data Services & Business Rules', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  describe('CodeGenerator', () => {
    it('should generate F001 when no firms exist', async () => {
      vi.spyOn(prisma.firm, 'findMany').mockResolvedValue([]);
      const code = await CodeGenerator.getNextFirmCode();
      expect(code).toBe('F001');
    });

    it('should reuse deleted lowest gap in firm sequence (e.g. F001, F003 present -> returns F002)', async () => {
      vi.spyOn(prisma.firm, 'findMany').mockResolvedValue([
        { firmCode: 'F001' },
        { firmCode: 'F003' },
      ] as any);
      const code = await CodeGenerator.getNextFirmCode();
      expect(code).toBe('F002');
    });

    it('should generate M001 for Permanent and N001 for Nominal', async () => {
      vi.spyOn(prisma.memberRecord, 'findMany').mockResolvedValue([]);
      const permCode = await CodeGenerator.getNextMemberCode('PERMANENT');
      const nomCode = await CodeGenerator.getNextMemberCode('NOMINAL');
      expect(permCode).toBe('M001');
      expect(nomCode).toBe('N001');
    });
  });

  describe('AreaService', () => {
    it('should throw "Area already inserted." on case-insensitive duplicate', async () => {
      vi.spyOn(prisma.area, 'findUnique').mockResolvedValue({
        id: 'area_1',
        nameNormalized: 'station road',
        displayName: 'Station Road',
      } as any);

      await expect(AreaService.create({ name: 'STATION ROAD' })).rejects.toThrow(
        'Area already inserted.'
      );
    });

    it('should update area spelling and normalized name', async () => {
      vi.spyOn(prisma.area, 'findUnique')
        .mockResolvedValueOnce({
          id: 'area_1',
          displayName: 'Station Road',
          nameNormalized: 'station road',
        } as any)
        .mockResolvedValueOnce(null);
      vi.spyOn(prisma.area, 'update').mockResolvedValue({
        id: 'area_1',
        displayName: 'Station Road East',
        nameNormalized: 'station road east',
      } as any);
      vi.spyOn(prisma.auditLog, 'create').mockResolvedValue({} as any);

      const result = await AreaService.update('area_1', { name: ' Station Road East ' }, 'usr_admin');

      expect(prisma.area.update).toHaveBeenCalledWith({
        where: { id: 'area_1' },
        data: { displayName: 'Station Road East', nameNormalized: 'station road east' },
      });
      expect(result.displayName).toBe('Station Road East');
    });

    it('should reject renaming an area to another area name', async () => {
      const updateSpy = vi.spyOn(prisma.area, 'update');
      vi.spyOn(prisma.area, 'findUnique')
        .mockResolvedValueOnce({
          id: 'area_1',
          displayName: 'Station Road',
          nameNormalized: 'station road',
        } as any)
        .mockResolvedValueOnce({
          id: 'area_2',
          displayName: 'Gamdi Vad',
          nameNormalized: 'gamdi vad',
        } as any);

      await expect(AreaService.update('area_1', { name: 'Gamdi Vad' })).rejects.toThrow(
        'Area already inserted.'
      );
      expect(updateSpy).not.toHaveBeenCalled();
    });

    it('should block deletion if linked firms exist', async () => {
      vi.spyOn(prisma.area, 'findUnique').mockResolvedValue({
        id: 'area_1',
        displayName: 'Gamdi Vad',
        _count: { firms: 3 },
      } as any);

      await expect(AreaService.delete('area_1')).rejects.toThrow(
        'Cannot delete area "Gamdi Vad" because 3 firm(s) are linked to it.'
      );
    });

    it('should update a sub-area spelling and normalized name', async () => {
      vi.spyOn(prisma.subArea, 'findUnique')
        .mockResolvedValueOnce({
          id: 'sub_1',
          areaId: 'area_1',
          displayName: 'Station East',
          nameNormalized: 'station east',
          area: { displayName: 'Station Road' },
        } as any)
        .mockResolvedValueOnce(null);
      vi.spyOn(prisma.subArea, 'update').mockResolvedValue({
        id: 'sub_1',
        areaId: 'area_1',
        displayName: 'Station West',
        nameNormalized: 'station west',
        createdAt: new Date(),
        updatedAt: new Date(),
      } as any);
      vi.spyOn(prisma.auditLog, 'create').mockResolvedValue({} as any);

      const result = await AreaService.updateSubArea('sub_1', { name: ' Station West ' }, 'usr_admin');

      expect(prisma.subArea.update).toHaveBeenCalledWith({
        where: { id: 'sub_1' },
        data: { displayName: 'Station West', nameNormalized: 'station west' },
      });
      expect(result.name).toBe('Station West');
    });

    it('should reject a sub-area name already used under the same area', async () => {
      const updateSpy = vi.spyOn(prisma.subArea, 'update');
      vi.spyOn(prisma.subArea, 'findUnique')
        .mockResolvedValueOnce({
          id: 'sub_1',
          areaId: 'area_1',
          displayName: 'Station East',
          area: { displayName: 'Station Road' },
        } as any)
        .mockResolvedValueOnce({
          id: 'sub_2',
          areaId: 'area_1',
          displayName: 'Station West',
        } as any);

      await expect(
        AreaService.updateSubArea('sub_1', { name: 'Station West' })
      ).rejects.toThrow('already exists under Station Road');
      expect(updateSpy).not.toHaveBeenCalled();
    });
  });

  describe('PATCH /api/v1/areas/:id', () => {
    const tokenFor = (role: 'SUPER_ADMIN' | 'OPERATOR') =>
      jwt.sign({ id: 'usr_1', username: 'admin', role }, env.JWT_SECRET);

    it('should require authentication', async () => {
      const response = await request(app)
        .patch('/api/v1/areas/area_1')
        .send({ name: 'Station Road East' });

      expect(response.status).toBe(401);
    });

    it('should restrict updates to super admins', async () => {
      const response = await request(app)
        .patch('/api/v1/areas/area_1')
        .set('Authorization', `Bearer ${tokenFor('OPERATOR')}`)
        .send({ name: 'Station Road East' });

      expect(response.status).toBe(403);
    });

    it('should validate the area name and update valid requests', async () => {
      const token = tokenFor('SUPER_ADMIN');
      const invalid = await request(app)
        .patch('/api/v1/areas/area_1')
        .set('Authorization', `Bearer ${token}`)
        .send({ name: 'A' });

      expect(invalid.status).toBe(400);

      vi.spyOn(prisma.area, 'findUnique')
        .mockResolvedValueOnce({
          id: 'area_1',
          displayName: 'Station Road',
          nameNormalized: 'station road',
        } as any)
        .mockResolvedValueOnce(null);
      vi.spyOn(prisma.area, 'update').mockResolvedValue({
        id: 'area_1',
        displayName: 'Station Road East',
        nameNormalized: 'station road east',
      } as any);
      vi.spyOn(prisma.auditLog, 'create').mockResolvedValue({} as any);

      const valid = await request(app)
        .patch('/api/v1/areas/area_1')
        .set('Authorization', `Bearer ${token}`)
        .send({ name: ' Station Road East ' });

      expect(valid.status).toBe(200);
      expect(valid.body.data.displayName).toBe('Station Road East');
    });
  });

  describe('PATCH /api/v1/areas/sub-areas/:id', () => {
    const tokenFor = (role: 'SUPER_ADMIN' | 'OPERATOR') =>
      jwt.sign({ id: 'usr_1', username: 'admin', role }, env.JWT_SECRET);

    it('should require authentication and restrict updates to super admins', async () => {
      const unauthenticated = await request(app)
        .patch('/api/v1/areas/sub-areas/sub_1')
        .send({ name: 'Station West' });
      expect(unauthenticated.status).toBe(401);

      const operator = await request(app)
        .patch('/api/v1/areas/sub-areas/sub_1')
        .set('Authorization', `Bearer ${tokenFor('OPERATOR')}`)
        .send({ name: 'Station West' });
      expect(operator.status).toBe(403);
    });

    it('should validate the name and update valid requests', async () => {
      const token = tokenFor('SUPER_ADMIN');
      const invalid = await request(app)
        .patch('/api/v1/areas/sub-areas/sub_1')
        .set('Authorization', `Bearer ${token}`)
        .send({ name: 'A' });
      expect(invalid.status).toBe(400);

      vi.spyOn(prisma.subArea, 'findUnique')
        .mockResolvedValueOnce({
          id: 'sub_1',
          areaId: 'area_1',
          displayName: 'Station East',
          nameNormalized: 'station east',
          area: { displayName: 'Station Road' },
        } as any)
        .mockResolvedValueOnce(null);
      vi.spyOn(prisma.subArea, 'update').mockResolvedValue({
        id: 'sub_1',
        areaId: 'area_1',
        displayName: 'Station West',
        nameNormalized: 'station west',
        createdAt: new Date(),
        updatedAt: new Date(),
      } as any);
      vi.spyOn(prisma.auditLog, 'create').mockResolvedValue({} as any);

      const valid = await request(app)
        .patch('/api/v1/areas/sub-areas/sub_1')
        .set('Authorization', `Bearer ${token}`)
        .send({ name: ' Station West ' });

      expect(valid.status).toBe(200);
      expect(valid.body.data.name).toBe('Station West');
    });
  });

  describe('SurnameService', () => {
    it('should throw "Surname already inserted." on case-insensitive duplicate', async () => {
      vi.spyOn(prisma.surname, 'findUnique').mockResolvedValue({
        id: 'sur_1',
        nameNormalized: 'patel',
        displayName: 'Patel',
      } as any);

      await expect(SurnameService.create({ name: 'patel' })).rejects.toThrow(
        'Surname already inserted.'
      );
    });

    it('should block deletion if linked member records exist', async () => {
      vi.spyOn(prisma.surname, 'findUnique').mockResolvedValue({
        id: 'sur_1',
        displayName: 'Patel',
        _count: { memberRecords: 5, individualMembers: 20 },
      } as any);

      await expect(SurnameService.delete('sur_1')).rejects.toThrow(
        'Cannot delete surname "Patel" because it is associated with 5 family record(s)'
      );
    });
  });

  describe('FirmService', () => {
    it('should block deletion if associated family records exist', async () => {
      vi.spyOn(prisma.firm, 'findUnique').mockResolvedValue({
        id: 'firm_1',
        firmCode: 'F001',
        firmName: 'Shree Umiya Krushi Kendra',
        _count: { memberRecords: 2 },
      } as any);

      await expect(FirmService.delete('firm_1')).rejects.toThrow(
        'Cannot delete firm "Shree Umiya Krushi Kendra (F001)" because 2 family record(s) are associated with it.'
      );
    });

    it('should create firm with auto-generated code and valid area', async () => {
      vi.spyOn(prisma.area, 'findUnique').mockResolvedValue({ id: 'area_1', displayName: 'Station Road' } as any);
      vi.spyOn(prisma.firm, 'findMany').mockResolvedValue([]);
      vi.spyOn(prisma.firm, 'create').mockResolvedValue({
        id: 'firm_1',
        firmCode: 'F001',
        firmName: 'Shree Umiya Krushi Kendra',
        areaId: 'area_1',
        pincode: '388001',
        address: 'APMC Market',
      } as any);
      vi.spyOn(prisma.auditLog, 'create').mockResolvedValue({} as any);

      const result = await FirmService.create({
        firmName: 'Shree Umiya Krushi Kendra',
        areaId: 'area_1',
        pincode: '388001',
        address: 'APMC Market',
      });

      expect(result.firmCode).toBe('F001');
      expect(result.firmName).toBe('Shree Umiya Krushi Kendra');
    });
  });
});
