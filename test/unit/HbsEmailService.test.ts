import path from "path";
import HbsEmailService from "../../src/services/Email/HbsEmailService";
import {EmailTransporter, SendMailOptions, SendMailResult} from "../../src/services/Email/EmailTransporter";

class RecordingTransporter implements EmailTransporter {
    public recorded: SendMailOptions[] = [];

    public async sendMail(options: SendMailOptions): Promise<SendMailResult> {
        this.recorded.push(options);
        return {messageId: options.messageId};
    }
}

describe("HbsEmailService", () => {
    const templatePath: string = path.join(__dirname, "fixtures", "email");

    it("passes headers to the transporter", async () => {
        const transporter: RecordingTransporter = new RecordingTransporter();
        const service: HbsEmailService = new HbsEmailService(transporter, templatePath);
        const headers: Record<string, string> = {"List-Unsubscribe": "<https://example.com/u/1>"};

        await service.send("from@example.com", "to@example.com", "Subject", "greeting", {name: "World"}, {headers});

        expect(transporter.recorded[0].headers).toEqual(headers);
    });

    it("leaves headers out when absent", async () => {
        const transporter: RecordingTransporter = new RecordingTransporter();
        const service: HbsEmailService = new HbsEmailService(transporter, templatePath);

        await service.send("from@example.com", "to@example.com", "Subject", "greeting", {name: "World"});

        expect("headers" in transporter.recorded[0]).toBe(false);
    });
});
