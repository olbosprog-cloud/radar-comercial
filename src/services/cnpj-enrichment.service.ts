import axios from 'axios';
import { db } from '../database/db.js';
import { CompanySize, NormalizedLead } from '../types/lead.js';
import { RoutingService } from './routing.service.js';
import { randomUUID } from 'crypto';

export interface CnpjLookupResult {
  cnpj: string;
  cnpj_formatado: string;
  razao_social: string;
  nome_fantasia: string;
  situacao_cadastral: string;
  data_abertura?: string;
  porte: CompanySize;
  capital_social?: number;
  natureza_juridica?: string;
  cnae_principal: string;
  cnae_descricao: string;
  socios: Array<{ nome: string; cargo: string }>;
  socios_proprietario: string;
  telefones: Array<{ numero: string; tipo: 'CELULAR' | 'FIXO'; whatsapp_limpo: string }>;
  telefone_comercial?: string;
  telefone_whatsapp?: string;
  whatsapp_url?: string;
  email?: string;
  logradouro: string;
  numero: string;
  complemento?: string;
  bairro: string;
  municipio: string;
  uf: string;
  cep: string;
  fonte: string;
}

function formatCnpj(digits: string): string {
  const c = digits.replace(/\D/g, '').padStart(14, '0');
  return `${c.slice(0, 2)}.${c.slice(2, 5)}.${c.slice(5, 8)}/${c.slice(8, 12)}-${c.slice(12, 14)}`;
}

function isBrazilianMobile(digits: string): boolean {
  const d = digits.replace(/\D/g, '');
  const local = d.startsWith('55') && d.length >= 12 ? d.slice(2) : d;
  // Celulares no Brasil têm 11 dígitos (DDD + 9xxxx-xxxx) ou começam com 9/8/7 após o DDD
  return local.length === 11 && local[2] === '9';
}

function formatBrPhone(ddd: string, num: string): string {
  const cleanNum = num.replace(/\D/g, '');
  if (cleanNum.length === 9) {
    return `(${ddd}) ${cleanNum.slice(0, 5)}-${cleanNum.slice(5)}`;
  }
  if (cleanNum.length === 8) {
    return `(${ddd}) ${cleanNum.slice(0, 4)}-${cleanNum.slice(4)}`;
  }
  return `(${ddd}) ${cleanNum}`;
}

export class CnpjEnrichmentService {
  private static getCache(cnpjDigits: string): CnpjLookupResult | null {
    try {
      const row = db
        .prepare('SELECT dados_json FROM cache_enriquecimento WHERE hash_chave = ?')
        .get(`cnpj_qsa:${cnpjDigits}`) as { dados_json: string } | undefined;
      return row ? JSON.parse(row.dados_json) : null;
    } catch {
      return null;
    }
  }

  private static setCache(cnpjDigits: string, data: CnpjLookupResult): void {
    try {
      db.prepare(`
        INSERT INTO cache_enriquecimento (hash_chave, tipo_provedor, dados_json, criado_em)
        VALUES (?, 'CNPJ_QSA', ?, datetime('now', 'localtime'))
        ON CONFLICT(hash_chave) DO UPDATE SET
          dados_json = excluded.dados_json,
          criado_em = datetime('now', 'localtime')
      `).run(`cnpj_qsa:${cnpjDigits}`, JSON.stringify(data));
    } catch (e) {
      console.error('[CnpjEnrichmentService] Erro ao gravar cache:', e);
    }
  }

  /**
   * Consulta CNPJ real em APIs públicas oficiais (OpenCNPJa -> BrasilAPI)
   * Retorna Quadro Societário (Nome do Proprietário / Sócios), Telefones, E-mail e Capital Social
   */
  public static async lookupCnpj(rawCnpj: string): Promise<CnpjLookupResult> {
    const cleanCnpj = (rawCnpj || '').replace(/\D/g, '');
    if (cleanCnpj.length !== 14) {
      throw new Error('CNPJ inválido. Informe os 14 dígitos do CNPJ.');
    }

    const cached = this.getCache(cleanCnpj);
    if (cached) return cached;

    // 1. Tenta OpenCNPJa (rápida, gratuita e completa com QSA + celulares + e-mails)
    try {
      const res = await axios.get(`https://open.cnpja.com/office/${cleanCnpj}`, {
        timeout: 10000,
        headers: { 'User-Agent': 'RadarComercialB2B/1.0' },
      });

      const d = res.data;
      if (d && d.taxId) {
        const members = Array.isArray(d.company?.members) ? d.company.members : [];
        const socios = members.map((m: any) => ({
          nome: m.person?.name || m.name || 'Sócio',
          cargo: m.role?.text || 'Sócio/Proprietário',
        }));

        // Se for Empresário Individual / MEI sem QSA explícito, o nome empresarial contém o nome do proprietário
        const razaoSocial = d.company?.name || '';
        const sociosText =
          socios.length > 0
            ? socios.map((s: any) => `${s.nome} (${s.cargo})`).join(' | ')
            : razaoSocial
            ? `${razaoSocial.replace(/\d{8,14}/g, '').trim()} (Titular / Empresário)`
            : 'Não informado na Receita';

        const rawPhones = Array.isArray(d.phones) ? d.phones : [];
        const telefones = rawPhones
          .filter((p: any) => p.area && p.number)
          .map((p: any) => {
            const digits = `${p.area}${p.number}`.replace(/\D/g, '');
            const mobile = p.type === 'MOBILE' || isBrazilianMobile(digits);
            return {
              numero: formatBrPhone(String(p.area), String(p.number)),
              tipo: mobile ? ('CELULAR' as const) : ('FIXO' as const),
              whatsapp_limpo: `55${digits}`,
            };
          });

        // Prioriza celular para WhatsApp
        const preferredPhone = telefones.find((t: any) => t.tipo === 'CELULAR') || telefones[0];
        const email = Array.isArray(d.emails) && d.emails[0]?.address ? d.emails[0].address : undefined;

        let porte: CompanySize = 'DEMAIS';
        const sizeAcronym = String(d.company?.size?.acronym || '').toUpperCase();
        const isSimei = Boolean(d.company?.simei?.optant);
        if (isSimei) porte = 'MEI';
        else if (sizeAcronym === 'ME') porte = 'ME';
        else if (sizeAcronym === 'EPP') porte = 'EPP';

        const mainAct = d.mainActivity || {};
        const cnaeRaw = String(mainAct.id || '4711301').padStart(7, '0');
        const cnaeFmt = `${cnaeRaw.slice(0, 4)}-${cnaeRaw.slice(4, 5)}/${cnaeRaw.slice(5, 7)}`;

        const result: CnpjLookupResult = {
          cnpj: cleanCnpj,
          cnpj_formatado: formatCnpj(cleanCnpj),
          razao_social: razaoSocial,
          nome_fantasia: d.alias || razaoSocial,
          situacao_cadastral: String(d.status?.text || 'ATIVA').toUpperCase(),
          data_abertura: d.founded || undefined,
          porte,
          capital_social: typeof d.company?.equity === 'number' ? d.company.equity : undefined,
          natureza_juridica: d.company?.nature?.text || undefined,
          cnae_principal: cnaeFmt,
          cnae_descricao: mainAct.text || 'Atividade Comercial',
          socios,
          socios_proprietario: sociosText,
          telefones,
          telefone_comercial: preferredPhone?.numero,
          telefone_whatsapp: preferredPhone?.whatsapp_limpo,
          whatsapp_url: preferredPhone ? `https://wa.me/${preferredPhone.whatsapp_limpo}` : undefined,
          email,
          logradouro: d.address?.street || '',
          numero: d.address?.number || 'S/N',
          complemento: d.address?.details || undefined,
          bairro: d.address?.district || '',
          municipio: d.address?.city || '',
          uf: d.address?.state || '',
          cep: d.address?.zip || '',
          fonte: 'Receita Federal (OpenCNPJa)',
        };

        this.setCache(cleanCnpj, result);
        return result;
      }
    } catch (err: any) {
      console.warn('[CnpjEnrichmentService] OpenCNPJa falhou, tentando BrasilAPI:', err.message);
    }

    // 2. Fallback: BrasilAPI
    try {
      const res = await axios.get(`https://brasilapi.com.br/api/cnpj/v1/${cleanCnpj}`, {
        timeout: 10000,
        headers: { 'User-Agent': 'RadarComercialB2B/1.0' },
      });
      const d = res.data;
      const qsa = Array.isArray(d.qsa) ? d.qsa : [];
      const socios = qsa.map((s: any) => ({
        nome: s.nome_socio || 'Sócio',
        cargo: s.qualificacao_socio || 'Sócio/Proprietário',
      }));
      const sociosText =
        socios.length > 0
          ? socios.map((s: any) => `${s.nome} (${s.cargo})`).join(' | ')
          : d.razao_social
          ? `${String(d.razao_social).replace(/\d{8,14}/g, '').trim()} (Titular)`
          : 'Não informado';

      const telefones: CnpjLookupResult['telefones'] = [];
      for (const rawTel of [d.ddd_telefone_1, d.ddd_telefone_2]) {
        const digits = String(rawTel || '').replace(/\D/g, '');
        if (digits.length >= 10) {
          const ddd = digits.slice(0, 2);
          const num = digits.slice(2);
          telefones.push({
            numero: formatBrPhone(ddd, num),
            tipo: isBrazilianMobile(digits) ? 'CELULAR' : 'FIXO',
            whatsapp_limpo: `55${digits}`,
          });
        }
      }

      const preferredPhone = telefones.find((t) => t.tipo === 'CELULAR') || telefones[0];

      let porte: CompanySize = 'DEMAIS';
      const pDesc = String(d.porte || '').toUpperCase();
      if (d.opcao_pelo_mei || pDesc.includes('MEI')) porte = 'MEI';
      else if (pDesc.includes('MICRO')) porte = 'ME';
      else if (pDesc.includes('PEQUENO')) porte = 'EPP';

      const cnaeRaw = String(d.cnae_fiscal || '4711301').padStart(7, '0');
      const cnaeFmt = `${cnaeRaw.slice(0, 4)}-${cnaeRaw.slice(4, 5)}/${cnaeRaw.slice(5, 7)}`;

      const result: CnpjLookupResult = {
        cnpj: cleanCnpj,
        cnpj_formatado: formatCnpj(cleanCnpj),
        razao_social: d.razao_social || '',
        nome_fantasia: d.nome_fantasia || d.razao_social || '',
        situacao_cadastral: String(d.descricao_situacao_cadastral || 'ATIVA').toUpperCase(),
        data_abertura: d.data_inicio_atividade || undefined,
        porte,
        capital_social: typeof d.capital_social === 'number' ? d.capital_social : undefined,
        natureza_juridica: d.natureza_juridica || undefined,
        cnae_principal: cnaeFmt,
        cnae_descricao: d.cnae_fiscal_descricao || 'Atividade Comercial',
        socios,
        socios_proprietario: sociosText,
        telefones,
        telefone_comercial: preferredPhone?.numero,
        telefone_whatsapp: preferredPhone?.whatsapp_limpo,
        whatsapp_url: preferredPhone ? `https://wa.me/${preferredPhone.whatsapp_limpo}` : undefined,
        email: d.email || undefined,
        logradouro: `${d.descricao_tipo_de_logradouro || ''} ${d.logradouro || ''}`.trim(),
        numero: d.numero || 'S/N',
        complemento: d.complemento || undefined,
        bairro: d.bairro || '',
        municipio: d.municipio || '',
        uf: d.uf || '',
        cep: d.cep || '',
        fonte: 'Receita Federal (BrasilAPI)',
      };

      this.setCache(cleanCnpj, result);
      return result;
    } catch (err: any) {
      throw new Error(`Não foi possível consultar este CNPJ nas bases públicas agora (${err?.response?.status || err.message}). Tente novamente em alguns segundos.`);
    }
  }

  /**
   * Converte o retorno da Receita em um NormalizedLead pronto para salvar no CRM
   */
  public static toNormalizedLead(info: CnpjLookupResult): NormalizedLead {
    const lead: NormalizedLead = {
      id: randomUUID(),
      cnpj: info.cnpj_formatado,
      razao_social: info.razao_social,
      nome_fantasia: info.nome_fantasia || info.razao_social,
      cnae_principal: info.cnae_principal,
      cnae_descricao: info.cnae_descricao,
      situacao_cadastral: (info.situacao_cadastral === 'ATIVA' ? 'ATIVA' : 'INAPTA') as any,
      data_abertura: info.data_abertura,
      porte: info.porte,
      logradouro: info.logradouro,
      numero: info.numero,
      complemento: info.complemento,
      bairro: info.bairro,
      municipio: info.municipio,
      uf: info.uf,
      cep: info.cep,
      telefone_comercial: info.telefone_comercial,
      telefone_whatsapp: info.telefone_whatsapp,
      email: info.email,
      socios_proprietario: info.socios_proprietario,
      capital_social: info.capital_social,
      natureza_juridica: info.natureza_juridica,
      status: 'NOVO_LEAD',
      anotacoes: `Proprietário/Sócios: ${info.socios_proprietario}`,
      tags: `CNPJ Receita Oficial, ${info.porte}`,
      origem_fonte: 'BRASIL_API',
      criado_em: new Date().toISOString(),
    };

    lead.whatsapp_url = RoutingService.generateWhatsAppUrl(lead) || info.whatsapp_url;
    return lead;
  }
}
