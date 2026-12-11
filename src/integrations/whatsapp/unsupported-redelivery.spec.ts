import { WhatsappService } from './whatsapp.service';

/** Meta sends "unsupported" first, then the same message id with the real text + ad: the placeholder is filled. */
describe('unsupported message re-delivered by Meta', () => {
  const make = (result: unknown) => {
    const query = jest.fn().mockResolvedValue(result);
    const service = Object.create(WhatsappService.prototype) as WhatsappService;
    (service as any).messageRepository = { manager: { query } };
    (service as any).logger = { warn: jest.fn() };
    return { service, query };
  };
  const real = { content: 'NOVA 1800W HAIR DRYER මිලදී ගැනීමට අවශ්‍යයි!\n[from the ad: Buy Buy.lk – NOVA 1800W HAIR DRYER]', message_type: 'text', media_url: null } as any;

  it('fills the placeholder and returns the conversation (pg [rows, count] shape)', async () => {
    const { service, query } = make([[{ conversation_id: 81010 }], 1]);
    await expect(service.fillUnsupportedPlaceholder({ company_id: 48 } as any, { message_id: 'wamid.X' }, real)).resolves.toBe(81010);
    expect(query.mock.calls[0][1]).toEqual(['wamid.X', 48, real.content, 'text', null]);
  });

  it('plain rows shape works too', async () => {
    const { service } = make([{ conversation_id: 7 }]);
    await expect(service.fillUnsupportedPlaceholder({ company_id: 1 } as any, { message_id: 'w' }, real)).resolves.toBe(7);
  });

  it('nothing to fill → null (a normal new message goes the usual way)', async () => {
    const { service } = make([[], 0]);
    await expect(service.fillUnsupportedPlaceholder({ company_id: 1 } as any, { message_id: 'w' }, real)).resolves.toBeNull();
  });

  it('never fills with another unsupported, or without a message id', async () => {
    const { service, query } = make([[{ conversation_id: 1 }], 1]);
    await expect(service.fillUnsupportedPlaceholder({ company_id: 1 } as any, { message_id: 'w' },
      { content: '[unsupported]\nThis message is unavailable.', message_type: 'text', media_url: null } as any)).resolves.toBeNull();
    await expect(service.fillUnsupportedPlaceholder({ company_id: 1 } as any, { message_id: '' }, real)).resolves.toBeNull();
    expect(query).not.toHaveBeenCalled();
  });
});
