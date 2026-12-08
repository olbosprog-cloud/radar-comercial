import { FastifyInstance } from 'fastify';
import { ListService } from '../services/list.service.js';
import { LeadService } from '../services/lead.service.js';
import { getConfigValue } from '../database/db.js';

export async function listsRoutes(app: FastifyInstance) {
  /**
   * Lista todas as listas de prospecção salvas
   */
  app.get('/api/lists', async () => {
    const lists = ListService.getAllLists();
    return {
      success: true,
      my_whatsapp_number: getConfigValue('MY_WHATSAPP_NUMBER', ''),
      lists,
    };
  });

  /**
   * Gera prévia (ou salva) uma lista de prospecção pronta para enviar ao WhatsApp do representante
   */
  app.post<{
    Body: {
      nome?: string;
      lead_ids?: string[];
      meu_whatsapp?: string;
      save?: boolean;
      incluir_proprietario?: boolean;
      incluir_endereco?: boolean;
      incluir_mapa?: boolean;
      incluir_link_whatsapp?: boolean;
    };
  }>('/api/lists/whatsapp-preview', async (req, reply) => {
    const {
      nome = `Lista de Prospecção ${new Date().toLocaleDateString('pt-BR')}`,
      lead_ids = [],
      meu_whatsapp,
      save = false,
      incluir_proprietario = true,
      incluir_endereco = false,
      incluir_mapa = false,
      incluir_link_whatsapp = true,
    } = req.body || {};

    let leads =
      lead_ids && lead_ids.length > 0
        ? ListService.getLeadsByIds(lead_ids)
        : LeadService.listLeads({ limit: 50 }).leads;

    if (leads.length === 0) {
      return reply.status(400).send({
        success: false,
        error: 'Nenhum estabelecimento selecionado ou encontrado para montar a lista.',
      });
    }

    let savedList = null;
    if (save) {
      savedList = ListService.createList(
        nome,
        leads.map((l) => l.id),
        meu_whatsapp
      );
    }

    const formatted = ListService.buildWhatsAppMessageChunks(nome, leads, meu_whatsapp, {
      incluir_proprietario,
      incluir_endereco,
      incluir_mapa,
      incluir_link_whatsapp,
    });

    return {
      success: true,
      list: savedList,
      total_leads: leads.length,
      my_whatsapp: formatted.clean_my_whatsapp,
      full_text: formatted.full_text,
      chunks: formatted.chunks,
    };
  });

  /**
   * Abre uma lista salva e gera os links prontos para reenviar ao WhatsApp
   */
  app.get<{
    Params: { id: string };
  }>('/api/lists/:id', async (req, reply) => {
    const list = ListService.getListById(req.params.id);
    if (!list) {
      return reply.status(404).send({ success: false, error: 'Lista não encontrada.' });
    }

    const leads = ListService.getLeadsByIds(list.lead_ids);
    const formatted = ListService.buildWhatsAppMessageChunks(list.nome, leads, list.meu_whatsapp);

    return {
      success: true,
      list,
      leads,
      full_text: formatted.full_text,
      chunks: formatted.chunks,
    };
  });

  /**
   * Exclui uma lista salva
   */
  app.delete<{
    Params: { id: string };
  }>('/api/lists/:id', async (req, reply) => {
    const deleted = ListService.deleteList(req.params.id);
    if (!deleted) {
      return reply.status(404).send({ success: false, error: 'Lista não encontrada.' });
    }
    return { success: true, message: 'Lista removida com sucesso!' };
  });
}
