import { parse } from 'csv-parse/sync';
import { NormalizedLead, CompanySize } from '../types/lead.js';
import { randomUUID } from 'crypto';
import { RoutingService } from './routing.service.js';

function normalizeHeader(str: string): string {
  return (str || '')
    .replace(/^\uFEFF/, '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
}

function formatCnpj(raw: string): string {
  const digits = (raw || '').replace(/\D/g, '');
  if (digits.length !== 14) return raw.trim();
  return `${digits.slice(0, 2)}.${digits.slice(2, 5)}.${digits.slice(5, 8)}/${digits.slice(8, 12)}-${digits.slice(12, 14)}`;
}

export class ImporterService {
  /**
   * Detecta se o texto enviado é apenas uma lista simples de CNPJs (ex: 1 por linha ou separados por vírgula)
   */
  public static extractRawCnpjsIfList(content: string): string[] {
    const trimmed = (content || '').replace(/^\uFEFF/, '').trim();
    if (!trimmed) return [];

    const firstLineNorm = normalizeHeader(trimmed.split(/\r?\n/)[0] || '');
    // Se a primeira linha tem cabeçalhos típicos de CSV, não é lista pura de CNPJs
    if (
      firstLineNorm.includes('razao') ||
      firstLineNorm.includes('fantasia') ||
      firstLineNorm.includes('municipio') ||
      firstLineNorm.includes('cnae')
    ) {
      return [];
    }

    const matches = trimmed.match(/\d{2}\.?\d{3}\.?\d{3}\/?\d{4}-?\d{2}/g) || [];
    const unique = new Set<string>();
    for (const m of matches) {
      const digits = m.replace(/\D/g, '');
      if (digits.length === 14) unique.add(digits);
    }
    return Array.from(unique);
  }

  /**
   * Converte conteúdo de arquivo CSV (Casa dos Dados, Receita Federal ou planilhas Excel) em NormalizedLead[]
   */
  public static parseCsv(csvContent: string): NormalizedLead[] {
    const cleanContent = (csvContent || '').replace(/^\uFEFF/, '').trim();
    if (!cleanContent) return [];

    // 1. Verifica se o usuário colou apenas uma lista de CNPJs (sem cabeçalho CSV)
    const rawCnpjs = this.extractRawCnpjsIfList(cleanContent);
    if (rawCnpjs.length > 0) {
      return rawCnpjs.map((digits) => ({
        id: randomUUID(),
        cnpj: formatCnpj(digits),
        razao_social: `Empresa CNPJ ${formatCnpj(digits)}`,
        nome_fantasia: `Empresa CNPJ ${formatCnpj(digits)}`,
        cnae_principal: '4711-3/01',
        situacao_cadastral: 'ATIVA',
        porte: 'ME',
        logradouro: '',
        numero: 'S/N',
        bairro: '',
        municipio: '',
        uf: 'GO',
        cep: '',
        status: 'NOVO_LEAD',
        origem_fonte: 'CSV_IMPORT',
        anotacoes: 'Importado por lista de CNPJs (aguardando consulta Receita).',
        criado_em: new Date().toISOString(),
      }));
    }

    // 2. Detecta delimitador (, ou ; ou tab)
    const firstLine = cleanContent.split(/\r?\n/)[0] || '';
    const semicolonCount = (firstLine.match(/;/g) || []).length;
    const commaCount = (firstLine.match(/,/g) || []).length;
    const tabCount = (firstLine.match(/\t/g) || []).length;
    const delimiter = tabCount > semicolonCount && tabCount > commaCount ? '\t' : semicolonCount >= commaCount ? ';' : ',';

    const records = parse(cleanContent, {
      columns: true,
      skip_empty_lines: true,
      trim: true,
      relax_column_count: true,
      delimiter,
    }) as Record<string, string>[];

    const leads: NormalizedLead[] = [];

    for (const row of records) {
      // Mapeia cabeçalhos normalizados (sem acento e lowercase)
      const normRow: Record<string, string> = {};
      for (const key of Object.keys(row)) {
        normRow[normalizeHeader(key)] = String(row[key] || '').trim();
      }

      const getVal = (...keys: string[]): string => {
        for (const k of keys) {
          const nk = normalizeHeader(k);
          if (normRow[nk]) return normRow[nk];
        }
        return '';
      };

      const rawCnpj = getVal('cnpj', 'cnpj_basico', 'numero_de_inscricao', 'nr_cnpj', 'documento');
      const cnpjDigits = rawCnpj.replace(/\D/g, '');
      if (cnpjDigits.length < 11) continue;
      const cnpj = cnpjDigits.length === 14 ? formatCnpj(cnpjDigits) : rawCnpj;

      const razaoSocial = getVal('razao_social', 'nome_empresarial', 'razao', 'empresa');
      const nomeFantasia = getVal('nome_fantasia', 'fantasia', 'nome') || razaoSocial || `Empresa ${cnpj}`;
      const cnae = getVal('cnae_principal', 'cnae', 'cnae_fiscal', 'codigo_cnae', 'atividade_principal');
      const cnaeDesc = getVal('cnae_descricao', 'descricao_cnae', 'cnae_fiscal_descricao', 'descricao_atividade', 'atividade_principal_descricao');
      const situacao = getVal('situacao_cadastral', 'situacao') || 'ATIVA';

      // Filtra apenas empresas ativas (aceita "ATIVA", "Ativa", "02", ou vazio)
      const sitUpper = situacao.toUpperCase();
      if (sitUpper && !sitUpper.includes('ATIV') && sitUpper !== '02' && sitUpper !== '2') continue;

      const logradouro = getVal('logradouro', 'rua', 'endereco', 'tipo_logradouro');
      const numero = getVal('numero', 'num', 'nro') || 'S/N';
      const complemento = getVal('complemento');
      const bairro = getVal('bairro', 'distrito', 'setor') || '';
      const municipio = getVal('municipio', 'cidade');
      const uf = (getVal('uf', 'estado') || 'GO').toUpperCase().slice(0, 2);
      const cep = getVal('cep');

      // Casa dos Dados pode trazer Telefone 1, Telefone 2, DDD + Telefone
      const ddd1 = getVal('ddd_1', 'ddd', 'ddd1');
      const tel1 = getVal('telefone_1', 'telefone', 'celular', 'whatsapp', 'ddd_telefone_1', 'contato_telefonico', 'fone');
      const tel2 = getVal('telefone_2', 'ddd_telefone_2', 'telefone2');

      const buildPhone = (raw: string, ddd: string) => {
        if (!raw) return '';
        const digits = raw.replace(/\D/g, '');
        if (digits.length === 8 || digits.length === 9) {
          return ddd ? `(${ddd}) ${raw}` : raw;
        }
        return raw;
      };

      const phone1Formatted = buildPhone(tel1, ddd1);
      const phone2Formatted = buildPhone(tel2, ddd1);

      // Prioriza celular (11 dígitos com 9) se houver 2 telefones
      const isMobile = (p: string) => {
        const d = p.replace(/\D/g, '');
        const local = d.startsWith('55') && d.length >= 12 ? d.slice(2) : d;
        return local.length === 11 && local[2] === '9';
      };

      const chosenPhone = isMobile(phone1Formatted)
        ? phone1Formatted
        : isMobile(phone2Formatted)
        ? phone2Formatted
        : phone1Formatted || phone2Formatted;

      const cleanPhone = RoutingService.cleanWhatsAppNumber(chosenPhone);
      const email = getVal('email', 'e_mail', 'correio_eletronico');
      const socios = getVal('socios', 'socio', 'quadro_societario', 'proprietario', 'qsa', 'socios_proprietario');
      const capitalRaw = getVal('capital_social', 'capital').replace(/[^\d.,]/g, '').replace(/\./g, '').replace(',', '.');
      const capitalSocial = capitalRaw && !isNaN(Number(capitalRaw)) ? Number(capitalRaw) : undefined;
      const naturezaJuridica = getVal('natureza_juridica', 'natureza');

      const porteRaw = getVal('porte', 'porte_empresa').toUpperCase();
      let porte: CompanySize = 'ME';
      if (porteRaw.includes('MEI') || getVal('mei', 'opcao_pelo_mei').toUpperCase() === 'SIM') porte = 'MEI';
      else if (porteRaw.includes('EPP') || porteRaw.includes('PEQUENO')) porte = 'EPP';
      else if (porteRaw.includes('DEMAIS') || porteRaw.includes('GRANDE')) porte = 'DEMAIS';

      const lead: NormalizedLead = {
        id: randomUUID(),
        cnpj,
        razao_social: razaoSocial || nomeFantasia,
        nome_fantasia: nomeFantasia || razaoSocial,
        cnae_principal: cnae || '4711-3/01',
        cnae_descricao: cnaeDesc || undefined,
        situacao_cadastral: 'ATIVA',
        data_abertura: getVal('data_abertura', 'data_de_abertura', 'data_inicio_atividade') || undefined,
        porte,
        logradouro,
        numero,
        complemento: complemento || undefined,
        bairro,
        municipio,
        uf,
        cep,
        telefone_comercial: chosenPhone || undefined,
        telefone_whatsapp: cleanPhone || undefined,
        whatsapp_url: cleanPhone ? `https://wa.me/${cleanPhone}` : undefined,
        email: email || undefined,
        socios_proprietario: socios || undefined,
        capital_social: capitalSocial,
        natureza_juridica: naturezaJuridica || undefined,
        status: 'NOVO_LEAD',
        origem_fonte: 'CSV_IMPORT',
        anotacoes: socios
          ? `Importado da Casa dos Dados • Sócio: ${socios}`
          : 'Importado de arquivo CSV (Casa dos Dados / Receita Federal).',
        tags: 'Casa dos Dados / CSV Oficial',
        criado_em: new Date().toISOString(),
      };

      leads.push(lead);
    }

    return leads;
  }

  /**
   * Converte conteúdo JSON em NormalizedLead[]
   */
  public static parseJson(jsonContent: string): NormalizedLead[] {
    const rawData = JSON.parse(jsonContent);
    const items = Array.isArray(rawData) ? rawData : [rawData];
    const leads: NormalizedLead[] = [];

    for (const item of items) {
      if (!item.cnpj) continue;
      const cleanPhone = RoutingService.cleanWhatsAppNumber(item.telefone_whatsapp || item.telefone_comercial || item.telefone);

      leads.push({
        id: item.id || randomUUID(),
        cnpj: item.cnpj,
        razao_social: item.razao_social || item.nome_fantasia || 'Sem Razão Social',
        nome_fantasia: item.nome_fantasia || item.razao_social || 'Sem Nome Fantasia',
        cnae_principal: item.cnae_principal || item.cnae || '4711-3/01',
        cnae_descricao: item.cnae_descricao,
        situacao_cadastral: 'ATIVA',
        data_abertura: item.data_abertura,
        porte: item.porte || 'ME',
        logradouro: item.logradouro || '',
        numero: item.numero || 'S/N',
        complemento: item.complemento,
        bairro: item.bairro || 'Centro',
        municipio: item.municipio || item.cidade || '',
        uf: (item.uf || 'GO').toUpperCase(),
        cep: item.cep || '',
        telefone_comercial: item.telefone_comercial || item.telefone,
        telefone_whatsapp: cleanPhone || undefined,
        whatsapp_url: cleanPhone ? `https://wa.me/${cleanPhone}` : undefined,
        email: item.email,
        site_url: item.site_url,
        instagram_url: item.instagram_url,
        socios_proprietario: item.socios_proprietario || item.socios,
        capital_social: item.capital_social ? Number(item.capital_social) : undefined,
        natureza_juridica: item.natureza_juridica,
        rating: item.rating ? Number(item.rating) : 0,
        total_reviews: item.total_reviews ? Number(item.total_reviews) : 0,
        latitude: item.latitude ? Number(item.latitude) : undefined,
        longitude: item.longitude ? Number(item.longitude) : undefined,
        status: item.status || 'NOVO_LEAD',
        origem_fonte: 'CSV_IMPORT',
        anotacoes: item.anotacoes || 'Importado via JSON',
        criado_em: new Date().toISOString(),
      });
    }

    return leads;
  }
}
