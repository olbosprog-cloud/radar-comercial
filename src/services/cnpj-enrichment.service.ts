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

  /**
   * Normaliza texto para comparação inteligente de nomes e cidades
   */
  private static normalizeForMatch(str: string): string {
    return (str || '')
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase()
      .replace(/[^a-z0-9\s]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  }

  private static extractSignificantTokens(str: string): string[] {
    const stopwords = new Set([
      'de', 'da', 'do', 'das', 'dos', 'e', 'em', 'no', 'na', 'nos', 'nas',
      'ltda', 'me', 'epp', 'eireli', 'sa', 's', 'a', 'comercio', 'comercial',
      'servicos', 'loja', 'lojas', 'unidade', 'filial', 'matriz',
    ]);
    return this.normalizeForMatch(str)
      .split(' ')
      .filter((w) => w.length >= 2 && !stopwords.has(w));
  }

  /**
   * Descobre o CNPJ REAL na base pública oficial da Receita Federal (via Wortic API)
   * a partir do Nome Fantasia + Cidade + UF, com cache em SQLite e alta precisão.
   */
  public static async discoverCnpjByName(
    nome: string,
    cidade: string,
    uf: string,
    addressHint?: string
  ): Promise<{ cnpj: string; cnpj_formatado: string; razao_social: string; nome_fantasia: string; cidade: string } | null> {
    const cleanName = this.normalizeForMatch(nome);
    if (!cleanName || cleanName.length < 3) return null;

    // Se a busca foi por GPS ("Localização Atual"), tenta extrair a cidade real do endereço do Google Maps
    let targetCity = cidade;
    if (!targetCity || this.normalizeForMatch(targetCity) === 'localizacao atual') {
      if (addressHint) {
        const m = addressHint.match(/,\s*([^,-]+?)\s*-\s*[A-Z]{2}\b/);
        if (m && m[1]) targetCity = m[1].trim();
      }
    }

    const cityNorm = this.normalizeForMatch(targetCity);
    const ufUpper = (uf || 'GO').toUpperCase().slice(0, 2);
    const cacheKey = `wortic_name:${ufUpper}:${cityNorm}:${cleanName}`;

    try {
      const row = db
        .prepare('SELECT dados_json FROM cache_enriquecimento WHERE hash_chave = ?')
        .get(cacheKey) as { dados_json: string } | undefined;
      if (row) {
        const parsed = JSON.parse(row.dados_json);
        return parsed?.found ? parsed.data : null;
      }
    } catch {
      // ignora erro de cache
    }

    const nameTokens = this.extractSignificantTokens(nome);
    if (nameTokens.length === 0) return null;

    const queries = [cleanName];
    if (nameTokens.length >= 2) queries.push(nameTokens.slice(0, 3).join(' '));
    if (nameTokens.length >= 2) queries.push(nameTokens.slice(-2).join(' '));

    const tried = new Set<string>();
    let bestMatch: { cnpj: string; cnpj_formatado: string; razao_social: string; nome_fantasia: string; cidade: string } | null = null;

    for (const q of queries) {
      if (!q || q.length < 3 || tried.has(q)) continue;
      tried.add(q);

      try {
        const res = await axios.get('https://cnpj.wortic.com/empresas', {
          params: { nome: q, uf: ufUpper },
          timeout: 6000,
          headers: { 'User-Agent': 'RadarComercialB2B/1.0' },
        });

        const empresas: any[] = res.data?.empresas || [];
        if (empresas.length === 0) continue;

        const scored = empresas
          .map((e) => {
            const empCityNorm = this.normalizeForMatch(e.cidade || '');
            const exactCity = Boolean(cityNorm && empCityNorm === cityNorm);

            // Evita confundir "Goiania" com "Aparecida de Goiania"
            const isGoianiaMismatch =
              (cityNorm === 'aparecida de goiania' && empCityNorm === 'goiania') ||
              (cityNorm === 'goiania' && empCityNorm === 'aparecida de goiania');

            if (cityNorm && !exactCity && isGoianiaMismatch) {
              return null;
            }
            if (cityNorm && !exactCity && !empCityNorm.includes(cityNorm) && !cityNorm.includes(empCityNorm)) {
              return null;
            }

            const candText = this.normalizeForMatch(`${e.nome_fantasia || ''} ${e.razao_social || ''}`);
            const matched = nameTokens.filter((t) => candText.includes(t)).length;
            const ratio = matched / nameTokens.length;
            const exactName =
              this.normalizeForMatch(e.nome_fantasia || '') === cleanName ||
              this.normalizeForMatch(e.razao_social || '') === cleanName;

            if (!exactName && (ratio < 0.65 || matched < Math.min(2, nameTokens.length))) {
              return null;
            }

            const score = (exactCity ? 5 : 1) + (exactName ? 4 : 0) + ratio * 2 + matched * 0.3;
            return { e, score };
          })
          .filter(Boolean)
          .sort((a: any, b: any) => b.score - a.score);

        if (scored.length > 0) {
          const top = (scored[0] as any).e;
          bestMatch = {
            cnpj: top.cnpj,
            cnpj_formatado: top.cnpj_formatado || formatCnpj(top.cnpj),
            razao_social: top.razao_social || '',
            nome_fantasia: top.nome_fantasia || '',
            cidade: top.cidade || '',
          };
          break;
        }
      } catch (err: any) {
        console.warn(`[Wortic Name Search] Falha para "${q}":`, err.message);
      }
    }

    // Grava no cache (incluindo negativo para evitar chamadas repetidas)
    try {
      db.prepare(`
        INSERT INTO cache_enriquecimento (hash_chave, tipo_provedor, dados_json, criado_em)
        VALUES (?, 'WORTIC_NAME', ?, datetime('now', 'localtime'))
        ON CONFLICT(hash_chave) DO UPDATE SET
          dados_json = excluded.dados_json,
          criado_em = datetime('now', 'localtime')
      `).run(cacheKey, JSON.stringify({ found: Boolean(bestMatch), data: bestMatch }));
    } catch {
      // ignora
    }

    return bestMatch;
  }

  /**
   * Busca detalhes cadastrais oficiais na Wortic (/cnpj/{cnpj}) — rápido e com cache
   */
  public static async fetchWorticCnpjDetails(cnpjDigits: string): Promise<any | null> {
    const clean = cnpjDigits.replace(/\D/g, '');
    if (clean.length !== 14) return null;

    const cacheKey = `wortic_detail:${clean}`;
    try {
      const row = db
        .prepare('SELECT dados_json FROM cache_enriquecimento WHERE hash_chave = ?')
        .get(cacheKey) as { dados_json: string } | undefined;
      if (row) return JSON.parse(row.dados_json);
    } catch {
      // ignora
    }

    try {
      const res = await axios.get(`https://cnpj.wortic.com/cnpj/${clean}`, {
        timeout: 6000,
        headers: { 'User-Agent': 'RadarComercialB2B/1.0' },
      });
      if (res.data && res.data.cnpj) {
        try {
          db.prepare(`
            INSERT INTO cache_enriquecimento (hash_chave, tipo_provedor, dados_json, criado_em)
            VALUES (?, 'WORTIC_DETAIL', ?, datetime('now', 'localtime'))
            ON CONFLICT(hash_chave) DO UPDATE SET
              dados_json = excluded.dados_json,
              criado_em = datetime('now', 'localtime')
          `).run(cacheKey, JSON.stringify(res.data));
        } catch {
          // ignora
        }
        return res.data;
      }
    } catch {
      // ignora
    }
    return null;
  }

  /**
   * Enriquece automaticamente um lote de leads vindos do Google Maps com:
   * 1) CNPJ Real oficial da Receita Federal (via Wortic)
   * 2) Porte real (MEI/ME/EPP/DEMAIS), Razão Social, CNAE Oficial, Capital Social, Data de Abertura
   * 3) Nome do Proprietário / Sócio (extraído do Titular quando Empresário/MEI, ou via OpenCNPJa QSA)
   */
  public static async enrichLeadsBatchWithRealCnpjs(
    leads: NormalizedLead[],
    options: { maxQsaLookups?: number } = {}
  ): Promise<{ cnpjsEncontrados: number; sociosEncontrados: number }> {
    const { maxQsaLookups = 5 } = options;
    let cnpjsEncontrados = 0;
    let sociosEncontrados = 0;
    let qsaAttempts = 0;

    // Processa em blocos paralelos de 4 para ficar muito rápido (~2s para 15 empresas)
    const batchSize = 4;
    for (let i = 0; i < leads.length; i += batchSize) {
      const slice = leads.slice(i, i + batchSize);
      await Promise.all(
        slice.map(async (lead) => {
          const isRealCnpj =
            lead.cnpj &&
            !lead.cnpj.startsWith('GPLACES-') &&
            !lead.cnpj.startsWith('OSM-') &&
            lead.cnpj.replace(/\D/g, '').length === 14;

          let realCnpjDigits = isRealCnpj ? lead.cnpj.replace(/\D/g, '') : '';

          // Passo 1: Descobre CNPJ real por Nome + Cidade + UF se ainda não tiver
          if (!realCnpjDigits) {
            const found = await this.discoverCnpjByName(
              lead.nome_fantasia || lead.razao_social,
              lead.municipio,
              lead.uf,
              lead.anotacoes
            );

            if (found) {
              realCnpjDigits = found.cnpj;
              lead.cnpj = found.cnpj_formatado;
              if (found.razao_social) lead.razao_social = found.razao_social;
              cnpjsEncontrados++;
            }
          }

          if (!realCnpjDigits) return;

          // Passo 2: Busca detalhes oficiais na Receita (Wortic /cnpj/{cnpj})
          const detail = await this.fetchWorticCnpjDetails(realCnpjDigits);
          if (detail) {
            if (detail.razao_social) lead.razao_social = detail.razao_social;
            if (detail.abertura) lead.data_abertura = detail.abertura;
            if (typeof detail.capital_social === 'number') lead.capital_social = detail.capital_social;
            if (detail.natureza_juridica?.descricao) lead.natureza_juridica = detail.natureza_juridica.descricao;
            if (detail.cnae_principal?.codigo) {
              const rawCnae = String(detail.cnae_principal.codigo).padStart(7, '0');
              lead.cnae_principal = `${rawCnae.slice(0, 4)}-${rawCnae.slice(4, 5)}/${rawCnae.slice(5, 7)}`;
              if (detail.cnae_principal.descricao) lead.cnae_descricao = detail.cnae_principal.descricao;
            }
            if (detail.endereco?.cep) lead.cep = detail.endereco.cep;
            if (detail.endereco?.bairro && (!lead.bairro || lead.bairro === 'Setor Comercial')) {
              lead.bairro = detail.endereco.bairro;
            }
            if (detail.endereco?.cidade && (!lead.municipio || lead.municipio === 'Localização Atual')) {
              lead.municipio = detail.endereco.cidade;
            }
            if (detail.email && !lead.email) lead.email = detail.email;

            // Porte real da Receita
            const isMei = Boolean(detail.mei?.optante);
            const porteCod = String(detail.porte?.codigo || '');
            if (isMei) lead.porte = 'MEI';
            else if (porteCod === '01') lead.porte = 'ME';
            else if (porteCod === '03') lead.porte = 'EPP';
            else if (porteCod === '05') lead.porte = 'DEMAIS';

            // Para Empresário Individual / MEI, a própria Razão Social traz o nome do proprietário!
            const natDesc = String(detail.natureza_juridica?.descricao || '').toLowerCase();
            if (!lead.socios_proprietario && (isMei || natDesc.includes('empresario (individual)'))) {
              const cleanOwner = String(detail.razao_social || '')
                .replace(/^\d{2}\.\d{3}\.\d{3}\s+/g, '')
                .replace(/\d{8,14}/g, '')
                .trim();
              if (cleanOwner.length >= 4) {
                lead.socios_proprietario = `${cleanOwner} (Proprietário / Titular)`;
                sociosEncontrados++;
              }
            }
          }

          // Passo 3: Se ainda não tem sócio (ex: LTDA), tenta OpenCNPJa QSA (com limite por lote)
          if (!lead.socios_proprietario && qsaAttempts < maxQsaLookups) {
            qsaAttempts++;
            try {
              const qsaInfo = await this.lookupCnpj(realCnpjDigits);
              if (qsaInfo.socios_proprietario) {
                lead.socios_proprietario = qsaInfo.socios_proprietario;
                sociosEncontrados++;
              }
              if (!lead.telefone_comercial && qsaInfo.telefone_comercial) {
                lead.telefone_comercial = qsaInfo.telefone_comercial;
                lead.telefone_whatsapp = qsaInfo.telefone_whatsapp;
                lead.whatsapp_url = RoutingService.generateWhatsAppUrl(lead) || qsaInfo.whatsapp_url;
              }
              if (!lead.email && qsaInfo.email) lead.email = qsaInfo.email;
            } catch {
              // rate limit ou indisponibilidade pontual — mantém CNPJ real já encontrado
            }
          }
        })
      );
    }

    return { cnpjsEncontrados, sociosEncontrados };
  }
}
