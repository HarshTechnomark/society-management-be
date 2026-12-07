import {
  DataTypes,
  Model,
  type CreationOptional,
  type InferAttributes,
  type InferCreationAttributes,
  type Sequelize,
} from 'sequelize';
import { dateColumn, fkColumn, idColumn, timestampColumns } from './_columns';
import type {
  CertificateRequestStatus,
  CertificateType,
  DuesPolicy,
  PdfStatus,
  RaisedBy,
  RequesterRole,
} from '../modules/documents/documents.constants';

/** Module 23 section 7.12: a certificate request (NOC, address proof, no dues, membership, duplicate share certificate). Records, not paranoid; `openKey` is not an attribute. Versioned. */
export class CertificateRequest extends Model<
  InferAttributes<CertificateRequest>,
  InferCreationAttributes<CertificateRequest>
> {
  declare id: CreationOptional<number>;
  declare societyId: number;
  declare unitId: number;
  declare certificateType: CertificateType;
  declare requesterResidentId: number;
  declare requesterUserId: CreationOptional<number | null>;
  declare requesterRole: RequesterRole;
  declare raisedBy: CreationOptional<RaisedBy>;
  declare purposeText: CreationOptional<string | null>;
  declare details: Record<string, unknown>;
  declare status: CertificateRequestStatus;
  declare duesPolicy: DuesPolicy;
  declare duesBalancePaise: CreationOptional<number | null>;
  declare feePaise: CreationOptional<number>;
  declare feeInvoiceId: CreationOptional<number | null>;
  declare feeInvoiceNo: CreationOptional<string | null>;
  declare feePaidAt: CreationOptional<Date | null>;
  declare feeWaivedBy: CreationOptional<number | null>;
  declare feeWaiveReason: CreationOptional<string | null>;
  declare approvalRequestId: CreationOptional<number | null>;
  declare decisionNote: CreationOptional<string | null>;
  declare certificateNo: CreationOptional<string | null>;
  declare issuedOn: CreationOptional<string | null>;
  declare validUntil: CreationOptional<string | null>;
  declare templateVersion: CreationOptional<number | null>;
  declare pdfStatus: CreationOptional<PdfStatus>;
  declare pdfFileId: CreationOptional<number | null>;
  declare pdfSha256: CreationOptional<string | null>;
  declare verifyCode: CreationOptional<string | null>;
  declare shareCertificateId: CreationOptional<number | null>;
  declare revokedAt: CreationOptional<Date | null>;
  declare revokedBy: CreationOptional<number | null>;
  declare revokeReason: CreationOptional<string | null>;
  declare cancelledAt: CreationOptional<Date | null>;
  declare version: CreationOptional<number>;
  declare createdBy: number | null;
  declare updatedBy: number | null;
  declare createdAt: CreationOptional<Date>;
  declare updatedAt: CreationOptional<Date>;

  static initModel(sequelize: Sequelize): void {
    const opt = (n: number) => ({ type: DataTypes.STRING(n), allowNull: true, defaultValue: null });
    const day = () => ({ type: DataTypes.DATEONLY, allowNull: true, defaultValue: null });
    CertificateRequest.init(
      {
        id: idColumn,
        societyId: fkColumn(false),
        unitId: fkColumn(false),
        certificateType: { type: DataTypes.STRING(16), allowNull: false },
        requesterResidentId: fkColumn(false),
        requesterUserId: fkColumn(true),
        requesterRole: { type: DataTypes.STRING(6), allowNull: false },
        raisedBy: { type: DataTypes.STRING(8), allowNull: false, defaultValue: 'RESIDENT' },
        purposeText: opt(300),
        details: { type: DataTypes.JSON, allowNull: false },
        status: { type: DataTypes.STRING(16), allowNull: false },
        duesPolicy: { type: DataTypes.STRING(14), allowNull: false },
        duesBalancePaise: { type: DataTypes.BIGINT, allowNull: true, defaultValue: null },
        feePaise: { type: DataTypes.BIGINT, allowNull: false, defaultValue: 0 },
        feeInvoiceId: fkColumn(true),
        feeInvoiceNo: opt(30),
        feePaidAt: dateColumn(),
        feeWaivedBy: fkColumn(true),
        feeWaiveReason: opt(300),
        approvalRequestId: fkColumn(true),
        decisionNote: opt(500),
        certificateNo: opt(30),
        issuedOn: day(),
        validUntil: day(),
        templateVersion: { type: DataTypes.SMALLINT.UNSIGNED, allowNull: true, defaultValue: null },
        pdfStatus: { type: DataTypes.STRING(15), allowNull: false, defaultValue: 'NOT_APPLICABLE' },
        pdfFileId: fkColumn(true),
        pdfSha256: opt(64),
        verifyCode: opt(16),
        shareCertificateId: fkColumn(true),
        revokedAt: dateColumn(),
        revokedBy: fkColumn(true),
        revokeReason: opt(300),
        cancelledAt: dateColumn(),
        version: { type: DataTypes.INTEGER.UNSIGNED, allowNull: false, defaultValue: 1 },
        createdBy: fkColumn(true),
        updatedBy: fkColumn(true),
        ...timestampColumns,
      },
      { sequelize, tableName: 'certificate_requests' },
    );
  }
}
