import axios from 'axios';
import { COMMERCIAL_SEGMENTS } from '../data/commercial-segments.js';

export interface CnaeItem {
  codigo: string;       // Ex: "4722-9/01"
  codigo_limpo: string; // Ex: "4722901"
  descricao: string;    // Ex: "Comércio varejista de carnes - açougues"
  busca_texto: string;  // Normalizado sem acentos para busca instantânea
}

function normalizeText(str: string): string {
  return (str || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim();
}

function formatCnaeCode(rawId: string): string {
  const digits = String(rawId || '').replace(/\D/g, '').padStart(7, '0');
  if (digits.length !== 7) return rawId;
  return `${digits.slice(0, 4)}-${digits.slice(4, 5)}/${digits.slice(5, 7)}`;
}

export class CnaeService {
  private static cache: CnaeItem[] | null = null;
  private static loadingPromise: Promise<CnaeItem[]> | null = null;

  /**
   * Carrega todos os 1.332 CNAEs oficiais diretamente da API pública do IBGE (com cache em memória)
   */
  public static async getAllCnaes(): Promise<CnaeItem[]> {
    if (this.cache && this.cache.length > 0) {
      return this.cache;
    }

    if (this.loadingPromise) {
      return this.loadingPromise;
    }

    this.loadingPromise = (async () => {
      try {
        const res = await axios.get('https://servicodados.ibge.gov.br/api/v2/cnae/subclasses', {
          timeout: 12000,
          headers: { 'User-Agent': 'RadarComercialB2B/1.0' },
        });

        const rawList = Array.isArray(res.data) ? res.data : [];
        const seen = new Set<string>();
        const items: CnaeItem[] = [];

        for (const row of rawList) {
          const clean = String(row.id || '').replace(/\D/g, '');
          if (!clean || seen.has(clean)) continue;
          seen.add(clean);

          const formatted = formatCnaeCode(clean);
          const desc = String(row.descricao || '').trim();
          // Formata capitalização legível
          const prettyDesc = desc.charAt(0).toUpperCase() + desc.slice(1).toLowerCase();

          items.push({
            codigo: formatted,
            codigo_limpo: clean,
            descricao: prettyDesc,
            busca_texto: normalizeText(`${clean} ${formatted} ${prettyDesc}`),
          });
        }

        if (items.length > 0) {
          this.cache = items;
          console.log(`📚 [CnaeService] ${items.length} CNAEs oficiais do IBGE carregados em memória.`);
          return items;
        }
      } catch (err: any) {
        console.warn('[CnaeService] Falha ao consultar IBGE CNAE, usando fallback local:', err.message);
      } finally {
        this.loadingPromise = null;
      }

      // Fallback local usando os segmentos já cadastrados no projeto
      const fallback: CnaeItem[] = [];
      for (const seg of COMMERCIAL_SEGMENTS) {
        for (const act of seg.atividades) {
          const clean = act.cnae.replace(/\D/g, '');
          fallback.push({
            codigo: act.cnae,
            codigo_limpo: clean,
            descricao: `${act.cnae_descricao} (${act.nome})`,
            busca_texto: normalizeText(`${clean} ${act.cnae} ${act.cnae_descricao} ${act.nome} ${act.palavras_chave.join(' ')}`),
          });
        }
      }
      this.cache = fallback;
      return fallback;
    })();

    return this.loadingPromise;
  }

  /**
   * Busca CNAEs por código (ex: "4722901" ou "4722-9/01") ou por qualquer palavra-chave (ex: "açougue", "padaria", "pet")
   */
  public static async searchCnaes(query: string, limit = 25): Promise<CnaeItem[]> {
    const all = await this.getAllCnaes();
    const q = normalizeText(query);

    if (!q) {
      // Retorna alguns CNAEs comerciais populares quando a busca está vazia
      const popularCodes = [
        '4722901', '4744001', '4741500', '4711302', '4712100',
        '4771701', '4781400', '4721102', '5611201', '4520001',
        '4530703', '9602501', '4789004', '4742300', '4744099',
      ];
      const popular = all.filter((c) => popularCodes.includes(c.codigo_limpo));
      return popular.length > 0 ? popular.slice(0, limit) : all.slice(0, limit);
    }

    const qDigits = q.replace(/\D/g, '');
    const tokens = q.split(/\s+/).filter(Boolean);

    const scored = all
      .map((item) => {
        let score = 0;
        if (qDigits && item.codigo_limpo.startsWith(qDigits)) score += 100;
        else if (qDigits && item.codigo_limpo.includes(qDigits)) score += 60;

        const allMatch = tokens.every((t) => item.busca_texto.includes(t));
        if (allMatch) {
          score += 50;
          if (normalizeText(item.descricao).includes(q)) score += 30;
        }
        return { item, score };
      })
      .filter((x) => x.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, limit)
      .map((x) => x.item);

    return scored;
  }

  /**
   * Converte uma descrição oficial burocrática do IBGE em um termo natural excelente para busca no Google Maps
   * Ex: "Comércio varejista de carnes - açougues" -> "açougues carnes"
   */
  public static toSearchQueryTerm(cnaeDescricao: string): string {
    if (!cnaeDescricao) return 'comércio';

    let clean = cnaeDescricao
      .replace(/^com[eé]rcio\s+varejista\s+de\s+/i, '')
      .replace(/^com[eé]rcio\s+atacadista\s+de\s+/i, '')
      .replace(/^atividades?\s+de\s+/i, '')
      .replace(/^servi[çc]os?\s+de\s+/i, '')
      .replace(/^manuten[çc][ãa]o\s+e\s+repara[çc][ãa]o\s+de\s+/i, 'oficina manutenção ')
      .replace(/\s+n[ãa]o\s+especificad[oa]s?\s+anteriormente/gi, '')
      .replace(/\s+em\s+geral/gi, '')
      .replace(/\s+especializadas?\s+em\s+/gi, ' ')
      .replace(/\s*-\s*/g, ' ')
      .replace(/[()]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();

    // Limita a ~6 palavras principais para manter a consulta ao Google Places muito precisa
    const words = clean.split(' ').filter((w) => w.length > 1);
    return words.slice(0, 6).join(' ') || cnaeDescricao;
  }
}
