import { db, getConfigValue, setConfigValue } from '../database/db.js';
import { NormalizedLead, ProspectingList } from '../types/lead.js';
import { RoutingService } from './routing.service.js';
import { randomUUID } from 'crypto';

export interface WhatsAppListChunk {
  parte: number;
  total_partes: number;
  inicio: number;
  fim: number;
  texto: string;
  whatsapp_send_url: string;
}

export class ListService {
  /**
   * Formata uma lista de leads em mensagens prontas para enviar ao próprio WhatsApp do representante,
   * com link direto clicável de cada cliente (wa.me/55...) para ir entrando em contato com 1 toque!
   */
  public static buildWhatsAppMessageChunks(
    listName: string,
    leads: NormalizedLead[],
    myWhatsappRaw?: string,
    options: {
      incluir_proprietario?: boolean;
      incluir_endereco?: boolean;
      incluir_mapa?: boolean;
      incluir_link_whatsapp?: boolean;
      chunk_size?: number;
    } = {}
  ): { full_text: string; chunks: WhatsAppListChunk[]; clean_my_whatsapp: string } {
    const {
      incluir_proprietario = true,
      incluir_endereco = false,
      incluir_mapa = false,
      incluir_link_whatsapp = true,
      chunk_size = 10,
    } = options;

    const myNumber = RoutingService.cleanWhatsAppNumber(myWhatsappRaw || getConfigValue('MY_WHATSAPP_NUMBER') || '') || '';

    const formatItem = (lead: NormalizedLead): string => {
      const lines: string[] = [];
      lines.push(`Nome: ${lead.nome_fantasia || lead.razao_social}`);

      if (incluir_proprietario && lead.socios_proprietario) {
        lines.push(`Socio: ${lead.socios_proprietario}`);
      }

      const isRealCnpj = lead.cnpj && !lead.cnpj.startsWith('GPLACES-') && !lead.cnpj.startsWith('OSM-');
      lines.push(`Cnpj: ${isRealCnpj ? lead.cnpj : 'Não informado'}`);
      lines.push(`Numero: ${lead.telefone_comercial || 'Não informado'}`);

      if (incluir_link_whatsapp) {
        const cleanClientPhone = RoutingService.cleanWhatsAppNumber(
          lead.telefone_whatsapp || lead.telefone_comercial || ''
        );
        lines.push(`WhatsApp: ${cleanClientPhone ? `https://wa.me/${cleanClientPhone}` : 'Sem WhatsApp'}`);
      }

      if (incluir_endereco) {
        const addr = [lead.logradouro, lead.numero, lead.bairro, `${lead.municipio}/${lead.uf}`]
          .filter(Boolean)
          .join(', ');
        lines.push(`Endereco: ${addr}`);
      }

      if (incluir_mapa && lead.latitude && lead.longitude) {
        lines.push(`Mapa: https://maps.google.com/?q=${lead.latitude},${lead.longitude}`);
      }

      return lines.join('\n');
    };

    const titleUpper = (listName || 'LISTA DE CONTATOS').trim().toUpperCase();
    const header = `*${titleUpper}*\n`;
    const allFormattedItems = leads.map((l) => formatItem(l));
    const full_text = `${header}\n${allFormattedItems.join('\n\n')}`;

    const totalChunks = Math.max(1, Math.ceil(leads.length / chunk_size));
    const chunks: WhatsAppListChunk[] = [];

    for (let i = 0; i < totalChunks; i++) {
      const start = i * chunk_size;
      const end = Math.min(start + chunk_size, leads.length);
      const sliceItems = allFormattedItems.slice(start, end);

      const partHeader =
        totalChunks > 1
          ? `*${titleUpper}* (Parte ${i + 1}/${totalChunks})\n`
          : header;

      const texto = `${partHeader}\n${sliceItems.join('\n\n')}`;
      const baseWa = myNumber ? `https://wa.me/${myNumber}` : 'https://wa.me/';
      const whatsapp_send_url = `${baseWa}?text=${encodeURIComponent(texto)}`;

      chunks.push({
        parte: i + 1,
        total_partes: totalChunks,
        inicio: start + 1,
        fim: end,
        texto,
        whatsapp_send_url,
      });
    }

    return { full_text, chunks, clean_my_whatsapp: myNumber };
  }

  public static createList(
    nome: string,
    leadIds: string[],
    meuWhatsapp?: string
  ): ProspectingList {
    const id = randomUUID();
    const cleanPhone = meuWhatsapp ? RoutingService.cleanWhatsAppNumber(meuWhatsapp) || meuWhatsapp.trim() : '';

    if (cleanPhone) {
      setConfigValue('MY_WHATSAPP_NUMBER', cleanPhone);
    }

    db.prepare(`
      INSERT INTO listas_prospeccao (id, nome, meu_whatsapp, lead_ids_json, total_leads, criado_em, atualizado_em)
      VALUES (?, ?, ?, ?, ?, datetime('now', 'localtime'), datetime('now', 'localtime'))
    `).run(id, nome.trim(), cleanPhone, JSON.stringify(leadIds), leadIds.length);

    return {
      id,
      nome: nome.trim(),
      meu_whatsapp: cleanPhone,
      lead_ids: leadIds,
      total_leads: leadIds.length,
      criado_em: new Date().toISOString(),
    };
  }

  public static getAllLists(): ProspectingList[] {
    const rows = db
      .prepare('SELECT * FROM listas_prospeccao ORDER BY atualizado_em DESC LIMIT 50')
      .all() as any[];

    return rows.map((r) => ({
      id: r.id,
      nome: r.nome,
      meu_whatsapp: r.meu_whatsapp || '',
      lead_ids: JSON.parse(r.lead_ids_json || '[]'),
      total_leads: r.total_leads || 0,
      criado_em: r.criado_em,
      atualizado_em: r.atualizado_em,
    }));
  }

  public static getListById(id: string): ProspectingList | null {
    const r = db.prepare('SELECT * FROM listas_prospeccao WHERE id = ?').get(id) as any;
    if (!r) return null;
    return {
      id: r.id,
      nome: r.nome,
      meu_whatsapp: r.meu_whatsapp || '',
      lead_ids: JSON.parse(r.lead_ids_json || '[]'),
      total_leads: r.total_leads || 0,
      criado_em: r.criado_em,
      atualizado_em: r.atualizado_em,
    };
  }

  public static deleteList(id: string): boolean {
    const res = db.prepare('DELETE FROM listas_prospeccao WHERE id = ?').run(id);
    return res.changes > 0;
  }

  public static getLeadsByIds(ids: string[]): NormalizedLead[] {
    if (!ids || ids.length === 0) return [];
    const placeholders = ids.map(() => '?').join(',');
    return db
      .prepare(`SELECT * FROM leads WHERE id IN (${placeholders})`)
      .all(...ids) as NormalizedLead[];
  }
}
