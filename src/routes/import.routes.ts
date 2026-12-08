import { FastifyInstance } from 'fastify';
import { ImporterService } from '../services/importer.service.js';
import { LeadService } from '../services/lead.service.js';
import { CnpjEnrichmentService } from '../services/cnpj-enrichment.service.js';
import { RoutingService } from '../services/routing.service.js';
import { db } from '../database/db.js';

export async function importRoutes(app: FastifyInstance) {
  /**
   * Importação via arquivo/texto CSV (Casa dos Dados / Receita) ou lista de CNPJs,
   * com opção de enriquecimento automático de Sócios / Proprietário (QSA) via Receita Federal!
   */
  app.post<{
    Body: {
      csv_text?: string;
      json_data?: any;
      auto_enrich_owners?: boolean;
      max_enrich?: number;
    };
  }>('/api/import', async (req, reply) => {
    const {
      csv_text,
      json_data,
      auto_enrich_owners = true,
      max_enrich = 15,
    } = req.body || {};

    try {
      let leads = [];

      if (csv_text && csv_text.trim()) {
        const trimmed = csv_text.trim();
        if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
          leads = ImporterService.parseJson(trimmed);
        } else {
          leads = ImporterService.parseCsv(trimmed);
        }
      } else if (json_data) {
        const jsonStr = typeof json_data === 'string' ? json_data : JSON.stringify(json_data);
        leads = ImporterService.parseJson(jsonStr);
      } else {
        return reply.status(400).send({
          success: false,
          error: 'Envie o arquivo CSV da Casa dos Dados, cole o conteúdo ou informe uma lista de CNPJs.',
        });
      }

      if (leads.length === 0) {
        return reply.status(400).send({
          success: false,
          error: 'Nenhum CNPJ válido e ativo foi identificado no arquivo/texto enviado.',
        });
      }

      // Enriquecimento automático de Sócios / Proprietário (QSA) na Receita Federal
      let enrichedOwnersCount = 0;
      let attemptedEnrich = 0;

      if (auto_enrich_owners) {
        const enrichLimit = Math.min(Number(max_enrich) || 15, 25);

        for (const lead of leads) {
          if (attemptedEnrich >= enrichLimit) break;

          const cleanDigits = (lead.cnpj || '').replace(/\D/g, '');
          if (cleanDigits.length !== 14) continue;
          if (lead.socios_proprietario && lead.municipio && lead.telefone_comercial) continue;

          attemptedEnrich++;
          try {
            const info = await CnpjEnrichmentService.lookupCnpj(cleanDigits);

            if (info.socios_proprietario) {
              lead.socios_proprietario = info.socios_proprietario;
              enrichedOwnersCount++;
            }
            if (!lead.razao_social || lead.razao_social.startsWith('Empresa CNPJ')) {
              lead.razao_social = info.razao_social || lead.razao_social;
            }
            if (!lead.nome_fantasia || lead.nome_fantasia.startsWith('Empresa CNPJ')) {
              lead.nome_fantasia = info.nome_fantasia || info.razao_social || lead.nome_fantasia;
            }
            if (!lead.telefone_comercial && info.telefone_comercial) {
              lead.telefone_comercial = info.telefone_comercial;
              lead.telefone_whatsapp = info.telefone_whatsapp;
              lead.whatsapp_url = RoutingService.generateWhatsAppUrl(lead) || info.whatsapp_url;
            }
            if (!lead.email && info.email) lead.email = info.email;
            if (!lead.cnae_descricao && info.cnae_descricao) {
              lead.cnae_principal = info.cnae_principal;
              lead.cnae_descricao = info.cnae_descricao;
            }
            if (!lead.logradouro && info.logradouro) lead.logradouro = info.logradouro;
            if ((!lead.numero || lead.numero === 'S/N') && info.numero) lead.numero = info.numero;
            if (!lead.bairro && info.bairro) lead.bairro = info.bairro;
            if (!lead.municipio && info.municipio) lead.municipio = info.municipio;
            if (info.uf) lead.uf = info.uf;
            if (!lead.cep && info.cep) lead.cep = info.cep;
            if (info.porte) lead.porte = info.porte;
            if (info.capital_social !== undefined) lead.capital_social = info.capital_social;
            if (info.natureza_juridica) lead.natureza_juridica = info.natureza_juridica;
            if (info.data_abertura) lead.data_abertura = info.data_abertura;

            lead.anotacoes = info.socios_proprietario
              ? `Proprietário/Sócio: ${info.socios_proprietario}`
              : lead.anotacoes;

            // Pausa breve para respeitar o limite de requisições da API pública gratuita
            if (attemptedEnrich < enrichLimit) {
              await new Promise((r) => setTimeout(r, 350));
            }
          } catch (enrichErr: any) {
            console.warn(`[Import Enrich] Falha ao enriquecer CNPJ ${cleanDigits}:`, enrichErr.message);
          }
        }
      }

      const insertedCount = LeadService.saveBatch(leads);

      // Recupera os IDs reais persistidos no banco (incluindo os que já existiam por CNPJ)
      const cnpjs = leads.map((l) => l.cnpj);
      const placeholders = cnpjs.map(() => '?').join(',');
      const savedRows = db
        .prepare(`SELECT id FROM leads WHERE cnpj IN (${placeholders})`)
        .all(...cnpjs) as { id: string }[];

      return {
        success: true,
        message: `${insertedCount} empresa(s) importada(s) com sucesso! ${enrichedOwnersCount} proprietário(s)/sócio(s) identificado(s) na Receita Federal.`,
        total_importados: insertedCount,
        total_socios_encontrados: enrichedOwnersCount,
        lead_ids: savedRows.map((r) => r.id),
        leads_amostra: leads.slice(0, 5),
      };
    } catch (err: any) {
      console.error('[Import Error]', err);
      return reply.status(500).send({
        success: false,
        error: `Erro ao importar arquivo: ${err?.message || err}`,
      });
    }
  });
}
